import { AttachmentBuilder, MessageFlags } from 'discord.js';
import { logger } from '../utils/logger.js';
import { isValidSessionDate, resolveXmlStore } from '../services/intradayXmlStore.js';

export const XML_BUTTON_NAME = 'dl_xml';
export const XML_BUTTON_LABEL = 'Download Intraday Levels XML';

export const XML_COPY = Object.freeze({
  success: 'Here is the intraday levels XML for that session.',
  missing: 'The intraday levels XML for that day is not available.',
  invalid: 'That intraday levels download link is not valid.',
  unavailable: 'Could not load the intraday levels XML right now. Please try again in a moment.',
});

export function xmlButtonCustomId(sessionDate) {
  return `${XML_BUTTON_NAME}:${sessionDate}`;
}

function sanitizeLog(value) {
  return String(value || '')
    .replace(/[\w-]{20,}\.[\w-]{5,}\.[\w-]{20,}/g, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

function memberDisplayName(interaction) {
  const display = interaction.member?.displayName
    || interaction.member?.nickname
    || interaction.user?.globalName
    || null;
  if (typeof display !== 'string') return null;
  const trimmed = display.trim();
  return trimmed ? trimmed.slice(0, 100) : null;
}

async function replyEphemeral(interaction, payload) {
  const body = { ...payload, flags: MessageFlags.Ephemeral };
  if (interaction.deferred && !interaction.replied) {
    const { flags, ...edit } = body;
    return interaction.editReply(edit);
  }
  if (interaction.replied || interaction.deferred) {
    return interaction.followUp(body);
  }
  return interaction.reply(body);
}

export async function handleIntradayXmlDownload(interaction, client, args = []) {
  const sessionDate = Array.isArray(args) ? args[0] : '';
  const userId = interaction.user?.id || '-';
  const channelId = interaction.channelId || interaction.channel?.id || null;
  const messageId = interaction.message?.id || null;

  try {
    if (!interaction.deferred && !interaction.replied) {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    }

    if (!isValidSessionDate(sessionDate)) {
      logger.warn('Intraday XML download rejected: invalid session date', {
        event: 'intraday_xml.invalid_session',
        userId,
        channelId,
        customId: interaction.customId,
      });
      await replyEphemeral(interaction, { content: XML_COPY.invalid });
      return;
    }

    const store = resolveXmlStore(client);
    if (!store) {
      logger.error('Intraday XML download failed: database unavailable', {
        event: 'intraday_xml.db_unavailable',
        userId,
        sessionDate,
        channelId,
      });
      await replyEphemeral(interaction, { content: XML_COPY.unavailable });
      return;
    }

    let session;
    try {
      session = await store.getSession(sessionDate);
    } catch (error) {
      logger.error('Intraday XML download failed while reading Postgres', {
        event: 'intraday_xml.read_failed',
        userId,
        sessionDate,
        channelId,
        error: sanitizeLog(error?.message),
      });
      await replyEphemeral(interaction, { content: XML_COPY.unavailable });
      return;
    }

    if (!session?.xml_content) {
      logger.warn('Intraday XML download missed: no stored file', {
        event: 'intraday_xml.missing',
        userId,
        sessionDate,
        channelId,
      });
      await replyEphemeral(interaction, { content: XML_COPY.missing });
      return;
    }

    try {
      await store.logDownload({
        sessionDate,
        discordUserId: String(interaction.user.id),
        discordUsername: String(interaction.user.username || 'unknown').slice(0, 100),
        discordDisplayName: memberDisplayName(interaction),
        channelId,
        messageId,
      });
    } catch (error) {
      logger.error('Intraday XML download log failed', {
        event: 'intraday_xml.log_failed',
        userId,
        sessionDate,
        channelId,
        error: sanitizeLog(error?.message),
      });
    }

    const filename = session.filename || `intraday-levels-${sessionDate}.xml`;
    const file = new AttachmentBuilder(Buffer.from(String(session.xml_content), 'utf8'), { name: filename });
    await replyEphemeral(interaction, {
      content: XML_COPY.success,
      files: [file],
    });
    logger.warn(`Intraday XML downloaded sessionDate=${sessionDate} userId=${userId} channelId=${channelId || '-'} messageId=${messageId || '-'}`);
  } catch (error) {
    logger.error('Intraday XML download handler failed', {
      event: 'intraday_xml.handler_failed',
      userId,
      sessionDate: sessionDate || '-',
      channelId,
      error: sanitizeLog(error?.message),
    });
    try {
      await replyEphemeral(interaction, { content: XML_COPY.unavailable });
    } catch (replyError) {
      logger.error('Intraday XML download could not send an error reply', {
        event: 'intraday_xml.reply_failed',
        userId,
        error: sanitizeLog(replyError?.message),
      });
    }
  }
}

export default {
  name: XML_BUTTON_NAME,
  execute: handleIntradayXmlDownload,
};
