import path from 'node:path';
import Busboy from 'busboy';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
} from 'discord.js';
import { logger, startupLog } from '../utils/logger.js';
import {
  XML_BUTTON_LABEL,
  xmlButtonCustomId,
} from '../handlers/intradayXmlButtons.js';
import {
  isValidSessionDate,
  resolveXmlStore,
} from '../services/intradayXmlStore.js';
import {
  DEFAULT_LIMITS,
  HttpError,
  TOFC_GUILD_ID,
  assertChannelAllowed,
  assertPermissions,
  authorize,
  clientIp,
  createWindowLimiter,
  discardBody,
  httpError,
  jumpUrl,
  mapDiscordError,
  mediaType,
  parseChannelId,
  parseContent,
  parseMentionEveryone,
  readPublishConfig,
  readRawBody,
  resolveChannel,
  sanitizeText,
  sendJson,
  writeLog,
  buildAllowedMentions,
} from './publish.js';

const SNOWFLAKE = /^\d{17,20}$/;
const MIB = 1024 * 1024;
const XML_SINGLE_FIELDS = new Set([
  'channelId',
  'sessionDate',
  'content',
  'mentionEveryone',
  'xmlFilename',
  'xmlContent',
  'summaryFilename',
  'summaryContent',
]);
const XML_FILE_FIELDS = new Set(['xml', 'xmlFile', 'file']);
const SUMMARY_FILE_FIELDS = new Set(['summary', 'summaryFile']);

export const XML_LIMITS = Object.freeze({
  ...DEFAULT_LIMITS,
  maxFiles: 2,
  maxFileBytes: 8 * MIB,
  maxTotalBytes: 9 * MIB,
  maxJsonBytes: 10 * MIB,
  maxFieldBytes: 8 * MIB,
  maxSummaryBytes: 256 * 1024,
});

function parseSessionDate(value) {
  if (typeof value !== 'string' || !isValidSessionDate(value.trim())) {
    throw httpError(400, 'invalid_session_date', 'sessionDate must be a real calendar day in YYYY-MM-DD form.');
  }
  return value.trim();
}

function decodeUpload(buffer, label) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw httpError(400, 'invalid_xml', `${label} cannot be empty.`);
  }
  if (buffer.includes(0)) {
    throw httpError(400, 'invalid_xml', `${label} must be UTF-8 text.`);
  }
  return buffer.toString('utf8');
}

function validateStoredFilename(filename, extension, label) {
  if (typeof filename !== 'string' || !filename.trim()) {
    throw httpError(400, 'invalid_filename', `${label} needs a filename.`);
  }
  if (/[\\/]/.test(filename)) {
    throw httpError(400, 'invalid_filename', `${label} filenames cannot include a directory.`);
  }
  const base = path.basename(filename).trim();
  if (!base || base === '.' || base === '..' || base.length > 128) {
    throw httpError(400, 'invalid_filename', `${label} filenames must be 1-128 characters.`);
  }
  if (!/^[\p{L}\p{N}._\- ()]+$/u.test(base)) {
    throw httpError(400, 'invalid_filename', `Filename "${base.slice(0, 64)}" has unsupported characters.`);
  }
  if (!base.toLowerCase().endsWith(extension)) {
    throw httpError(400, 'invalid_filename', `${label} filename must end with ${extension}.`);
  }
  return base;
}

function parseXmlContent(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw httpError(400, 'invalid_xml', 'xmlContent is required.');
  }
  if (!value.includes('<')) {
    throw httpError(400, 'invalid_xml', 'xmlContent must contain XML markup.');
  }
  return value;
}

function parseOptionalSummary(filename, content, sessionDate, limits) {
  const hasFilename = typeof filename === 'string' && filename.trim();
  const hasContent = typeof content === 'string' && content.length > 0;
  if (!hasFilename && !hasContent) {
    return { summaryFilename: null, summaryContent: null };
  }
  if (!hasContent) {
    throw httpError(400, 'invalid_summary', 'summaryContent is required when a summary is provided.');
  }
  if (Buffer.byteLength(content, 'utf8') > limits.maxSummaryBytes) {
    throw httpError(413, 'payload_too_large', `summaryContent must be at most ${limits.maxSummaryBytes} bytes.`);
  }
  const summaryFilename = validateStoredFilename(
    hasFilename ? filename : `intraday-levels-${sessionDate}.txt`,
    '.txt',
    'Summary',
  );
  return { summaryFilename, summaryContent: content };
}

function pickXmlFile(files) {
  const xmlFiles = files.filter((file) => XML_FILE_FIELDS.has(file.field) || String(file.filename || '').toLowerCase().endsWith('.xml'));
  const summaryFiles = files.filter((file) => SUMMARY_FILE_FIELDS.has(file.field) || String(file.filename || '').toLowerCase().endsWith('.txt'));
  if (xmlFiles.length > 1) {
    throw httpError(400, 'too_many_files', 'Send only one XML file.');
  }
  if (summaryFiles.length > 1) {
    throw httpError(400, 'too_many_files', 'Send only one summary file.');
  }
  const unknown = files.filter((file) => !xmlFiles.includes(file) && !summaryFiles.includes(file));
  if (unknown.length) {
    throw httpError(400, 'unsupported_file_type', 'Only an XML file and an optional .txt summary can be uploaded.');
  }
  return { xmlFile: xmlFiles[0] || null, summaryFile: summaryFiles[0] || null };
}

function normalizeXmlPayload(input, limits) {
  const channelId = parseChannelId(input.channelId);
  const sessionDate = parseSessionDate(input.sessionDate);
  const content = parseContent(input.content);
  const mentionEveryone = parseMentionEveryone(input.mentionEveryone);
  const { xmlFile, summaryFile } = pickXmlFile(input.files || []);

  const xmlContent = xmlFile
    ? decodeUpload(xmlFile.buffer, 'The XML file')
    : parseXmlContent(input.xmlContent);
  if (Buffer.byteLength(xmlContent, 'utf8') > limits.maxFileBytes) {
    throw httpError(413, 'payload_too_large', `The XML file must be at most ${limits.maxFileBytes} bytes.`);
  }
  if (!xmlContent.includes('<')) {
    throw httpError(400, 'invalid_xml', 'xmlContent must contain XML markup.');
  }

  const xmlFilename = validateStoredFilename(
    (typeof input.xmlFilename === 'string' && input.xmlFilename.trim())
      || xmlFile?.filename
      || `intraday-levels-${sessionDate}.xml`,
    '.xml',
    'XML',
  );

  let summaryFilename = input.summaryFilename;
  let summaryContent = input.summaryContent;
  if (summaryFile) {
    summaryContent = decodeUpload(summaryFile.buffer, 'The summary file');
    summaryFilename = (typeof summaryFilename === 'string' && summaryFilename.trim()) || summaryFile.filename;
  }
  const summary = parseOptionalSummary(summaryFilename, summaryContent, sessionDate, limits);

  return {
    channelId,
    sessionDate,
    content,
    mentionEveryone,
    xmlFilename,
    xmlContent,
    ...summary,
  };
}

async function parseXmlJsonBody(req, limits) {
  const raw = await readRawBody(req, limits.maxJsonBytes);
  let data;
  try {
    data = JSON.parse(raw.toString('utf8') || '');
  } catch {
    throw httpError(400, 'invalid_json', 'Request body is not valid JSON.');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw httpError(400, 'invalid_json', 'JSON body must be an object.');
  }
  return normalizeXmlPayload({
    channelId: data.channelId,
    sessionDate: data.sessionDate,
    content: data.content,
    mentionEveryone: data.mentionEveryone,
    xmlFilename: data.xmlFilename,
    xmlContent: data.xmlContent,
    summaryFilename: data.summaryFilename,
    summaryContent: data.summaryContent,
    files: [],
  }, limits);
}

function parseXmlMultipart(req, limits) {
  return new Promise((resolve, reject) => {
    let busboy;
    try {
      busboy = Busboy({
        headers: req.headers,
        defParamCharset: 'utf8',
        limits: {
          files: limits.maxFiles,
          fileSize: limits.maxFileBytes + 1,
          fields: limits.maxFields,
          fieldSize: limits.maxFieldBytes + 1,
        },
      });
    } catch {
      reject(httpError(400, 'invalid_multipart', 'Could not read the multipart body. Check the form boundary.'));
      return;
    }

    const fields = new Map();
    const files = [];
    let pendingFiles = 0;
    let finished = false;
    let settled = false;
    let totalBytes = 0;

    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
      req.unpipe(busboy);
      busboy.destroy();
      if (!req.readableEnded && !req.destroyed) req.resume();
    };

    const succeed = () => {
      if (settled || pendingFiles > 0 || !finished) return;
      settled = true;
      resolve({ fields, files: files.filter(Boolean) });
    };

    busboy.on('field', (name, value, info) => {
      if (settled) return;
      if (info?.valueTruncated || Buffer.byteLength(value) > limits.maxFieldBytes) {
        fail(httpError(413, 'payload_too_large', `Form field "${String(name).slice(0, 40)}" exceeds the size limit.`));
        return;
      }
      if (XML_SINGLE_FIELDS.has(name) && fields.has(name)) {
        fail(httpError(400, 'duplicate_field', `Field "${name}" was sent more than once.`));
        return;
      }
      fields.set(name, value);
    });

    busboy.on('file', (name, stream, info) => {
      const index = files.length;
      files.push(null);
      pendingFiles += 1;
      const chunks = [];
      let truncated = false;
      stream.on('data', (chunk) => {
        if (settled) return;
        totalBytes += chunk.length;
        if (totalBytes > limits.maxTotalBytes) {
          stream.resume();
          fail(httpError(
            413,
            'payload_too_large',
            `Combined uploads must be at most ${limits.maxTotalBytes} bytes.`,
          ));
          return;
        }
        chunks.push(chunk);
      });
      stream.on('limit', () => {
        truncated = true;
      });
      stream.on('error', () => {
        fail(httpError(400, 'invalid_multipart', 'Could not read an uploaded file.'));
      });
      stream.on('end', () => {
        pendingFiles -= 1;
        if (settled) return;
        const buffer = Buffer.concat(chunks);
        if (truncated || buffer.length > limits.maxFileBytes) {
          fail(httpError(413, 'payload_too_large', `Each upload must be at most ${limits.maxFileBytes} bytes.`));
          return;
        }
        files[index] = {
          field: name,
          filename: info.filename,
          mimeType: info.mimeType,
          buffer,
        };
        succeed();
      });
    });

    busboy.on('filesLimit', () => {
      fail(httpError(400, 'too_many_files', `At most ${limits.maxFiles} files can be attached.`));
    });
    busboy.on('fieldsLimit', () => {
      fail(httpError(400, 'too_many_fields', 'Too many form fields.'));
    });
    busboy.on('error', () => {
      fail(httpError(400, 'invalid_multipart', 'Could not read the multipart body.'));
    });
    busboy.on('finish', () => {
      finished = true;
      succeed();
    });
    req.on('error', () => {
      fail(httpError(400, 'invalid_multipart', 'Could not read the multipart body.'));
    });

    req.pipe(busboy);
  });
}

async function parseXmlRequest(req, limits) {
  const type = mediaType(req.headers['content-type']);
  if (type === 'application/json') {
    return parseXmlJsonBody(req, limits);
  }
  if (type === 'multipart/form-data') {
    const { fields, files } = await parseXmlMultipart(req, limits);
    return normalizeXmlPayload({
      channelId: fields.get('channelId'),
      sessionDate: fields.get('sessionDate'),
      content: fields.get('content'),
      mentionEveryone: fields.get('mentionEveryone'),
      xmlFilename: fields.get('xmlFilename'),
      xmlContent: fields.get('xmlContent'),
      summaryFilename: fields.get('summaryFilename'),
      summaryContent: fields.get('summaryContent'),
      files,
    }, limits);
  }
  throw httpError(415, 'unsupported_media_type', 'Content-Type must be application/json or multipart/form-data.');
}

function requireStore(getStore) {
  const store = getStore();
  if (!store) {
    throw httpError(503, 'database_unavailable', 'Postgres is required to store daily intraday levels XML.');
  }
  return store;
}

function buildDownloadRow(sessionDate) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(xmlButtonCustomId(sessionDate))
      .setLabel(XML_BUTTON_LABEL)
      .setStyle(ButtonStyle.Primary),
  );
}

export function createPublishXmlHandler(options = {}) {
  if (typeof options.getClient !== 'function') {
    throw new Error('createPublishXmlHandler requires getClient');
  }

  const limits = { ...XML_LIMITS, ...options.limits };
  const now = options.now || (() => Date.now());
  const readConfig = options.readConfig || (() => readPublishConfig());
  const log = options.logger || logger;
  const getStore = options.getStore || (() => resolveXmlStore(options.getClient()));
  const limiters = {
    auth: createWindowLimiter(now, limits.windowMs),
    publish: createWindowLimiter(now, limits.windowMs),
  };

  return async function publishXmlHandler(req, res) {
    let ip = '-';
    let channelId = '-';
    try {
      ip = clientIp(req);
      const config = readConfig();
      authorize(req, config, limiters, limits, ip);

      const payload = await parseXmlRequest(req, limits);
      channelId = payload.channelId;
      assertChannelAllowed(payload.channelId, config);

      const store = requireStore(getStore);
      try {
        await store.upsertSession({
          sessionDate: payload.sessionDate,
          filename: payload.xmlFilename,
          xmlContent: payload.xmlContent,
          summaryFilename: payload.summaryFilename,
          summaryContent: payload.summaryContent,
          channelId: payload.channelId,
        });
      } catch (error) {
        writeLog(log, `Publish XML store error sessionDate=${payload.sessionDate} message=${sanitizeText(error?.message)}`);
        throw httpError(503, 'database_unavailable', 'Could not store the intraday levels XML.');
      }

      const channel = await resolveChannel(options.getClient(), payload.channelId);
      const files = [];
      if (payload.summaryContent) {
        files.push({
          attachment: Buffer.from(payload.summaryContent, 'utf8'),
          name: payload.summaryFilename,
          contentType: 'text/plain; charset=utf-8',
        });
      }
      await assertPermissions(channel, {
        embeds: [],
        files: [{ name: payload.xmlFilename }],
        mentionEveryone: payload.mentionEveryone,
      });

      const messagePayload = {
        allowedMentions: buildAllowedMentions(payload.mentionEveryone),
        components: [buildDownloadRow(payload.sessionDate)],
      };
      if (payload.content) messagePayload.content = payload.content;
      if (files.length) messagePayload.files = files;

      let sent;
      try {
        sent = await channel.send(messagePayload);
      } catch (error) {
        writeLog(log, `Publish XML discord error code=${error?.code ?? error?.name ?? '-'} message=${sanitizeText(error?.message)}`);
        throw mapDiscordError(error);
      }

      const messageId = String(sent?.id ?? '');
      if (!SNOWFLAKE.test(messageId)) {
        throw httpError(502, 'discord_send_failed', 'Discord did not return a message id.');
      }

      try {
        await store.updateMessage({
          sessionDate: payload.sessionDate,
          channelId: channel.id,
          messageId,
        });
      } catch (error) {
        writeLog(log, `Publish XML message id update failed sessionDate=${payload.sessionDate} message=${sanitizeText(error?.message)}`);
      }

      const body = {
        ok: true,
        messageId,
        sessionDate: payload.sessionDate,
        channelId: channel.id,
        url: jumpUrl(TOFC_GUILD_ID, channel.id, messageId),
      };
      writeLog(
        log,
        `Publish XML posted messageId=${messageId} channelId=${channel.id} sessionDate=${payload.sessionDate} filename=${payload.xmlFilename} mentionEveryone=${payload.mentionEveryone} contentLength=${payload.content.length} ip=${ip}`,
      );
      sendJson(res, 201, body);
    } catch (error) {
      if (error instanceof HttpError) {
        const cause = error.cause ? ` cause=${sanitizeText(error.cause.message)}` : '';
        writeLog(log, `Publish XML rejected status=${error.status} error=${error.code} channelId=${channelId} ip=${ip}${cause}`);
        if (!res.headersSent) sendJson(res, error.status, { error: error.code, message: error.message }, error.headers);
        discardBody(req);
        return;
      }
      writeLog(log, `Publish XML failed status=500 error=internal_error channelId=${channelId} ip=${ip} message=${sanitizeText(error?.message)}`);
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'internal_error', message: 'The XML publish request failed.' });
      }
      discardBody(req);
    }
  };
}

export function createXmlDownloadsHandler(options = {}) {
  const limits = { ...XML_LIMITS, ...options.limits };
  const now = options.now || (() => Date.now());
  const readConfig = options.readConfig || (() => readPublishConfig());
  const log = options.logger || logger;
  const getStore = options.getStore || (() => resolveXmlStore(options.getClient?.()));
  const limiters = {
    auth: createWindowLimiter(now, limits.windowMs),
    publish: createWindowLimiter(now, limits.windowMs),
  };

  return async function xmlDownloadsHandler(req, res) {
    let ip = '-';
    try {
      ip = clientIp(req);
      const config = readConfig();
      authorize(req, config, limiters, limits, ip);

      const store = requireStore(getStore);
      const date = typeof req.query?.date === 'string' ? req.query.date.trim() : '';
      if (date) {
        if (!isValidSessionDate(date)) {
          throw httpError(400, 'invalid_session_date', 'date must be a real calendar day in YYYY-MM-DD form.');
        }
        let stats;
        try {
          stats = await store.getDownloadStats(date);
        } catch (error) {
          writeLog(log, `XML downloads stats error sessionDate=${date} message=${sanitizeText(error?.message)}`);
          throw httpError(503, 'database_unavailable', 'Could not read intraday levels download stats.');
        }
        if (!stats) {
          throw httpError(404, 'xml_not_found', `No intraday levels XML is stored for ${date}.`);
        }
        sendJson(res, 200, {
          ok: true,
          sessionDate: stats.sessionDate,
          totalDownloads: stats.totalDownloads,
          uniqueMembers: stats.uniqueMembers,
          members: stats.members,
        });
        return;
      }

      let days;
      try {
        days = await store.listRecentDownloadSummaries(30);
      } catch (error) {
        writeLog(log, `XML downloads summary error message=${sanitizeText(error?.message)}`);
        throw httpError(503, 'database_unavailable', 'Could not read intraday levels download stats.');
      }
      sendJson(res, 200, { ok: true, days });
    } catch (error) {
      if (error instanceof HttpError) {
        writeLog(log, `XML downloads rejected status=${error.status} error=${error.code} ip=${ip}`);
        if (!res.headersSent) sendJson(res, error.status, { error: error.code, message: error.message }, error.headers);
        discardBody(req);
        return;
      }
      writeLog(log, `XML downloads failed status=500 error=internal_error ip=${ip} message=${sanitizeText(error?.message)}`);
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'internal_error', message: 'The XML download stats request failed.' });
      }
      discardBody(req);
    }
  };
}

export function mountXmlRoutes(app, client, options = {}) {
  const readConfig = options.readConfig || readPublishConfig;
  const snapshot = readConfig();
  if (!snapshot.enabled) {
    startupLog('XML publish endpoint disabled: POST /internal/publish-xml and GET /internal/xml-downloads refuse every request until PUBLISH_SECRET is set');
  } else {
    startupLog('XML publish endpoints enabled: POST /internal/publish-xml and GET /internal/xml-downloads');
  }

  const shared = {
    getClient: () => client,
    readConfig,
    logger: options.logger,
    limits: options.limits,
    now: options.now,
    getStore: options.getStore,
  };

  app.post('/internal/publish-xml', createPublishXmlHandler(shared));
  app.get('/internal/xml-downloads', createXmlDownloadsHandler(shared));
}
