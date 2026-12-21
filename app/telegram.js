// SPDX-FileCopyrightText: 2026 CyberSport Masters <git@csmpro.ru>
// SPDX-License-Identifier: AGPL-3.0-only

const { Bot, isTransientError } = require('node-telegram-bot-api');
const logger = require('./logger');
const { getHealthData } = require('./health');

let bot = null;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const getErrorMessage = (error) => error?.description || error?.message || String(error);

const telegramCall = async (fn, context = {}) => {
  const MAX_ATTEMPTS = 3;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      return await fn();
    } catch (error) {
      const errorMessage = getErrorMessage(error);
      const isRateLimit = error?.errorCode === 429 || errorMessage.includes('429 Too Many Requests') || errorMessage.includes('Too Many Requests');
      const isServerError = (error?.errorCode >= 500 && error?.errorCode < 600) || /\b(?:500|502|503)\b/.test(errorMessage);
      const isConnectionError = isTransientError(error) || error?.code === 'ECONNRESET' || error?.code === 'ETIMEDOUT' || error?.code === 'ECONNREFUSED' || errorMessage.includes('socket');

      if ((isRateLimit || isServerError || isConnectionError) && attempt < MAX_ATTEMPTS) {
        let waitMs = 1000 * attempt;
        const retryAfter = error?.retryAfter ?? error?.parameters?.retry_after;

        if (isRateLimit && Number.isFinite(retryAfter)) {
          waitMs = retryAfter * 1000;
        }

        logger.warn(`Telegram API retry (attempt ${attempt}/${MAX_ATTEMPTS})`, {
          ...context,
          waitMs,
          error: errorMessage
        });
        await sleep(waitMs);
        continue;
      }

      throw error;
    }
  }
};

const init = (env) => {
  bot = new Bot(env.TELEGRAM_BOT_TOKEN, { maxRetries: 0 });
};

const setStartMessage = ({ env, db, template, debounce, cleanup }) => {
  let startMessageId = env.START_MESSAGE_ID || db.getSystemValue('start_message_id');

  const updateMessage = async () => {
    const healthData = getHealthData({ db, debounce, cleanup, template, pretty: true });
    const message = template.render(template.startMessageLines, healthData);

    try {
      if (startMessageId) {
        await telegramCall(
          () => bot.api.editMessageText({
            chat_id: env.TELEGRAM_CHAT_ID,
            message_id: startMessageId,
            text: message,
            parse_mode: 'HTML',
            link_preview_options: { is_disabled: true }
          }),
          { action: 'editStartMessage' }
        );
        logger.debug('Start message updated', { messageId: startMessageId });
      } else {
        const sentMessage = await telegramCall(
          () => bot.api.sendMessage({
            chat_id: env.TELEGRAM_CHAT_ID,
            text: message,
            parse_mode: 'HTML',
            link_preview_options: { is_disabled: true },
            message_thread_id: env.TELEGRAM_THREAD_ID ? parseInt(env.TELEGRAM_THREAD_ID, 10) : undefined
          }),
          { action: 'sendStartMessage' }
        );
        startMessageId = sentMessage.message_id;
        db.setSystemValue('start_message_id', startMessageId);
        logger.info('Start message sent', { messageId: startMessageId });
      }
    } catch (error) {
      if (getErrorMessage(error).includes('message is not modified')) {
        logger.info('Start message is not modified, skipping update');
      } else {
        logger.error('Failed to update start message', { error: getErrorMessage(error), code: error?.code, stack: error?.stack });
      }
    }
  };

  if (env.TELEGRAM_CHAT_ID) {
    updateMessage();
    setInterval(updateMessage, 60000);
  }
};

const sendNotification = async ({ message, taskId, taskNumber, chatId, threadId }) => {
  try {
    const options = {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true }
    };

    if (threadId) {
      options.message_thread_id = parseInt(threadId, 10);
    }

    const sentMessage = await telegramCall(
      () => bot.api.sendMessage({ chat_id: chatId, text: message, ...options }),
      { action: 'sendNotification', taskNumber }
    );
    const db = require('./database');
    db.setMessageId(taskId, sentMessage.message_id);

    logger.info(`Sent to Telegram`, { taskNumber, messageId: sentMessage.message_id });
    return sentMessage.message_id;
  } catch (error) {
    logger.error(`Telegram send failed`, { taskNumber, error: getErrorMessage(error), code: error?.code });
    return null;
  }
};

const editNotification = async ({ message, taskId, taskNumber, chatId }) => {
  const db = require('./database');
  const messageId = db.getMessageId(taskId);
  if (!messageId) return null;

  try {
    await telegramCall(
      () => bot.api.editMessageText({
        chat_id: chatId,
        message_id: messageId,
        text: message,
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true }
      }),
      { action: 'editNotification', taskNumber }
    );

    logger.info(`Edited in Telegram`, { taskNumber, messageId });
    return messageId;
  } catch (error) {
    if (getErrorMessage(error).includes('message is not modified')) {
      logger.info(`Message unchanged, skipped edit`, { taskNumber });
      return messageId;
    }
    logger.error(`Telegram edit failed`, { taskNumber, error: getErrorMessage(error), code: error?.code });
    return null;
  }
};

const deleteNotification = async ({ messageId, chatId }) => {
  try {
    await telegramCall(
      () => bot.api.deleteMessage({ chat_id: chatId, message_id: messageId }),
      { action: 'deleteNotification', messageId }
    );
    logger.info(`Deleted from Telegram`, { messageId });
    return true;
  } catch (error) {
    logger.error(`Telegram delete failed`, { messageId, error: getErrorMessage(error), code: error?.code });
    return false;
  }
};

const sendDm = async ({ telegramUserId, message, label }) => {
  try {
    await telegramCall(
      () => bot.api.sendMessage({
        chat_id: telegramUserId,
        text: message,
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true }
      }),
      { action: 'sendDm', telegramUserId }
    );
    logger.info('DM sent', { telegramUserId, label });
    return true;
  } catch (error) {
    logger.warn('DM send failed (user may not have started bot)', {
      telegramUserId,
      error: getErrorMessage(error)
    });
    return false;
  }
};

const setupCommands = (template) => {
  bot.command('start', async (ctx) => {
    if (ctx.chat?.type !== 'private') return;

    const message = template.render(template.startLines, {});
    try {
      await telegramCall(
        () => ctx.reply(message, {
          parse_mode: 'HTML',
          link_preview_options: { is_disabled: true }
        }),
        { action: 'startCommand' }
      );
    } catch (error) {
      logger.error('Failed to send /start response', { error: getErrorMessage(error) });
    }
  });

  bot.startPolling(undefined, {
    onError: (error) => {
      logger.warn('Bot polling error', { code: error?.code, message: getErrorMessage(error) });
    }
  }).catch((error) => {
    logger.error('Bot polling stopped', { code: error?.code, error: getErrorMessage(error), stack: error?.stack });
  });
  logger.info('Bot polling started');
};

module.exports = {
  init,
  setStartMessage,
  sendNotification,
  editNotification,
  deleteNotification,
  sendDm,
  setupCommands
};
