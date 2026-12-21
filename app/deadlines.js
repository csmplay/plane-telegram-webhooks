// SPDX-FileCopyrightText: 2026 CyberSport Masters <git@csmpro.ru>
// SPDX-License-Identifier: AGPL-3.0-only

const db = require('./database');
const telegramService = require('./telegram');
const template = require('./template');
const { getTelegramUserId } = require('./users');
const { escapeHtml, formatDate, formatTaskReference } = require('./formatters');
const planeApi = require('./plane-api');
const logger = require('./logger');
const { CronExpressionParser } = require('cron-parser');
const { ENV } = require('./config');

const DEFAULT_CHECK_CRON = '0 10 * * *'; // daily at 10:00
const DEFAULT_NOTIFY_DAYS = [7, 2, 0];

let schedulerTimer = null;

const parseCron = (expr) => {
  try {
    return CronExpressionParser.parse(expr.trim(), { tz: ENV.TZ });
  } catch {
    return null;
  }
};

const scheduleNext = (cronExpr, config) => {
  const interval = parseCron(cronExpr);
  if (!interval) {
    logger.error('Invalid cron expression', { cronExpr });
    return;
  }

  const next = interval.next().toDate();
  const delay = next.getTime() - Date.now();

  logger.info('Next deadline check scheduled', { at: next.toISOString(), cronExpr });

  schedulerTimer = setTimeout(() => {
    checkDeadlines(config).catch(error => {
      logger.error('Deadline check failed', { error: error.message });
    }).finally(() => {
      scheduleNext(cronExpr, config);
    });
  }, delay);
};

const buildApproachingMessage = async (deadline, daysUntil, config) => {
  const { labels } = template;
  const { baseUrl, workspaceSlug, apiKey } = config;
  const projectId = deadline.project;
  const [project, issue] = await Promise.all([
    planeApi.getProject(projectId, baseUrl, workspaceSlug, apiKey),
    planeApi.getIssueDetails(deadline.task_number, projectId, baseUrl, workspaceSlug, apiKey)
  ]);
  const { issueUrl, projectLine } = formatTaskReference({
    id: deadline.task_number,
    project: projectId,
    sequence_id: issue?.sequence_id
  }, project, config);
  const taskName = escapeHtml(deadline.task_name);
  const taskHeader = issueUrl ? `<a href="${issueUrl}">${taskName}</a>` : taskName;
  const formattedDate = escapeHtml(formatDate(deadline.target_date, labels.dateFormat));

  return template.render(template.reminderApproachingLines, {
    taskHeader,
    projectLine,
    deadline: formattedDate,
    days: String(daysUntil)
  });
};

const sendDmToAssignees = async (assigneesJson, message) => {
  let assignees;
  try {
    assignees = JSON.parse(assigneesJson || '[]');
  } catch {
    assignees = [];
  }

  if (!assignees.length || !message) return { sent: false, hasUnmapped: false };

  let sent = false;
  let hasUnmapped = false;

  for (const assignee of assignees) {
    const telegramUserId = getTelegramUserId(assignee);
    if (!telegramUserId) {
      hasUnmapped = true;
      continue;
    }

    const ok = await telegramService.sendDm({ telegramUserId, message, label: 'deadline' });
    if (ok) sent = true;
  }

  return { sent, hasUnmapped };
};

const getDaysUntil = (targetDate, tz) => {
  const now = new Date();

  let todayStr;
  if (tz) {
    todayStr = now.toLocaleDateString('en-CA', { timeZone: tz });
  } else {
    todayStr = now.toLocaleDateString('en-CA');
  }

  const today = new Date(todayStr + 'T00:00:00');
  const target = new Date(targetDate + 'T00:00:00');

  return Math.round((target.getTime() - today.getTime()) / 86400000);
};

const checkDeadlines = async (config) => {
  const notifyDays = (config.notifyDays || DEFAULT_NOTIFY_DAYS).slice().sort((a, b) => b - a);
  const tz = config.tz;

  let deadlines;
  try {
    deadlines = db.getActiveDeadlines();
  } catch (error) {
    logger.error('Failed to fetch active deadlines', { error: error.message });
    return;
  }

  for (const deadline of deadlines) {
    const daysUntil = getDaysUntil(deadline.target_date, tz);
    if (daysUntil < 0) continue; // past deadline, never notify again

    const notified = new Set(
      (deadline.notified_milestones || '')
        .split(',')
        .filter(Boolean)
        .map(Number)
    );

    // Find milestones we've crossed or passed but haven't notified for
    const missed = notifyDays.filter(m => m >= daysUntil && !notified.has(m));

    if (missed.length > 0) {
      // Pick smallest missed milestone (closest to deadline, most urgent) for message
      const milestone = missed[missed.length - 1];
      const message = await buildApproachingMessage(deadline, daysUntil, config);
      const { sent, hasUnmapped } = await sendDmToAssignees(deadline.assignees, message);
      if (sent || hasUnmapped) {
        // Mark ALL missed milestones as notified (not just the one we sent)
        db.markMilestonesNotified(deadline.task_number, missed);
        logger.debug('Sent deadline reminder', {
          taskNumber: deadline.task_number,
          milestone,
          missed: missed.join(','),
          daysUntil,
          targetDate: deadline.target_date,
          sent,
          skippedUnmapped: hasUnmapped && !sent
        });
      }
    }
  }
};

const start = (config) => {
  stop();

  const cronExpr = config.checkCron || DEFAULT_CHECK_CRON;
  const interval = parseCron(cronExpr);

  if (!interval) {
    logger.error('Invalid DEADLINE_CHECK_CRON expression', { cronExpr });
    return;
  }

  const tz = config.tz;
  const notifyDays = config.notifyDays || DEFAULT_NOTIFY_DAYS;
  logger.info('Deadline reminder checker started', {
    cron: cronExpr,
    tz: tz || 'local',
    notifyDays: notifyDays.join(', ')
  });

  scheduleNext(cronExpr, config);
};

const stop = () => {
  if (schedulerTimer) {
    clearTimeout(schedulerTimer);
    schedulerTimer = null;
  }
};

module.exports = {
  recordDeadline: (issue, taskNumber, stateGroup) => {
    if (!issue.target_date) {
      db.deleteDeadline(taskNumber);
      return;
    }

    const assignees = (issue.assignees || [])
      .filter(a => a?.id)
      .map(a => ({ id: a.id, display_name: a.display_name }));

    db.upsertDeadline(
      taskNumber,
      issue.name,
      issue.target_date,
      issue.project,
      stateGroup,
      JSON.stringify(assignees)
    );

    logger.debug('Recorded deadline', {
      taskNumber,
      targetDate: issue.target_date,
      stateGroup
    });
  },
  checkDeadlines,
  start,
  stop
};
