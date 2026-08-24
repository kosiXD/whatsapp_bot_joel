// Personal WhatsApp Bot — single-file build
// Connects via phone-number pairing code (no QR code). See README.md for setup.

require('dotenv').config();

const path = require('path');
const os = require('os');
const fs = require('fs-extra');
const pino = require('pino');
let sharp;
try {
  sharp = require('sharp');
} catch (err) {
  console.warn('⚠️ sharp disabled on this server:', err.message);
  sharp = null;
}
const ffmpeg = require('fluent-ffmpeg');
const ffmpegPath = require('ffmpeg-static');
const webpmux = require('node-webpmux');
const { Boom } = require('@hapi/boom');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  Browsers,
  downloadMediaMessage,
} = require('@whiskeysockets/baileys');

ffmpeg.setFfmpegPath(ffmpegPath);

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const config = {
  prefix: process.env.BOT_PREFIX || '.',
  sessionDir: process.env.SESSION_DIR || 'auth_info_baileys',
  ownerNumbers: (process.env.OWNER_NUMBERS || '')
    .split(',')
    .map((n) => n.trim())
    .filter(Boolean),
  stickerPackName: process.env.STICKER_PACK_NAME || 'My Bot',
  stickerAuthor: process.env.STICKER_AUTHOR || 'Personal Bot',
  antiDeleteMode: process.env.ANTI_DELETE_MODE === 'owner-dm' ? 'owner-dm' : 'same-chat',
};

// ---------------------------------------------------------------------------
// Logger
// ---------------------------------------------------------------------------

const logger = pino({ level: process.env.LOG_LEVEL || 'warn' });

// ---------------------------------------------------------------------------
// Media download helper
// ---------------------------------------------------------------------------

async function downloadToBuffer(sock, msg) {
  return downloadMediaMessage(
    msg,
    'buffer',
    {},
    { logger: sock.logger, reuploadRequest: sock.updateMediaMessage }
  );
}

// ---------------------------------------------------------------------------
// Message store — needed for anti-delete and .vo lookups since Baileys
// doesn't ship a built-in store anymore. Keeps recent messages in memory
// (capped) and best-effort persists them to disk so a restart doesn't lose
// everything.
// ---------------------------------------------------------------------------

const MAX_MESSAGES = 5000;
const STORE_FILE = path.join(__dirname, 'data', 'message-store.json');

class MessageStore {
  constructor() {
    this.messages = new Map();
    this._load();
  }

  _load() {
    try {
      if (fs.existsSync(STORE_FILE)) {
        const raw = fs.readJsonSync(STORE_FILE);
        for (const [key, value] of Object.entries(raw)) {
          this.messages.set(key, value);
        }
      }
    } catch (err) {
      // Corrupt or missing store file — start fresh rather than crash.
    }
  }

  _persist() {
    try {
      fs.outputJsonSync(STORE_FILE, Object.fromEntries(this.messages));
    } catch (err) {
      // Best-effort only; losing the on-disk cache isn't fatal.
    }
  }

  _keyFor(remoteJid, id) {
    return `${remoteJid}:${id}`;
  }

  save(msg) {
    if (!msg?.key?.id || !msg?.key?.remoteJid || !msg.message) return;

    this.messages.set(this._keyFor(msg.key.remoteJid, msg.key.id), msg);

    if (this.messages.size > MAX_MESSAGES) {
      const oldestKey = this.messages.keys().next().value;
      this.messages.delete(oldestKey);
    }

    if (this.messages.size % 20 === 0) this._persist();
  }

  get(remoteJid, id) {
    if (!remoteJid || !id) return null;
    return this.messages.get(this._keyFor(remoteJid, id)) || null;
  }
}

const store = new MessageStore();

// ---------------------------------------------------------------------------
// Status cache — lets .savestat re-send the most recent status seen
// per contact. Resets on restart; statuses vanish from WhatsApp after 24h.
// ---------------------------------------------------------------------------

const recentStatuses = new Map();
const MAX_STATUS_AGE_MS = 24 * 60 * 60 * 1000;

function cacheStatus(msg) {
  const sender = msg.key.participant || msg.key.remoteJid;
  if (!sender) return;
  recentStatuses.set(sender, { msg, timestamp: Date.now() });
  const cutoff = Date.now() - MAX_STATUS_AGE_MS;
  for (const [k, v] of recentStatuses) {
    if (v.timestamp < cutoff) recentStatuses.delete(k);
  }
}

function getRecentStatus(senderJid) {
  const entry = recentStatuses.get(senderJid);
  if (!entry) return null;
  if (Date.now() - entry.timestamp > MAX_STATUS_AGE_MS) {
    recentStatuses.delete(senderJid);
    return null;
  }
  return entry.msg;
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

function unwrapViewOnce(message) {
  if (!message) return message;
  return (
    message.viewOnceMessage?.message ||
    message.viewOnceMessageV2?.message ||
    message.viewOnceMessageV2Extension?.message ||
    message
  );
}

// .vo — reply to a view-once photo/video/voice note to reveal it
async function cmdVo({ sock, msg }) {
  const chatId = msg.key.remoteJid;
  const contextInfo = msg.message?.extendedTextMessage?.contextInfo;
  const quoted = contextInfo?.quotedMessage;
  const stanzaId = contextInfo?.stanzaId;

  if (!quoted || !stanzaId) {
    return sock.sendMessage(
      chatId,
      { text: 'Reply to a view-once photo, video, or voice note with .vo' },
      { quoted: msg }
    );
  }

  let target = unwrapViewOnce(quoted);

  const looksEmpty = !target.imageMessage && !target.videoMessage && !target.audioMessage;
  if (looksEmpty) {
    const cached = store.get(chatId, stanzaId);
    if (cached?.message) target = unwrapViewOnce(cached.message);
  }

  const mediaType = target.imageMessage
    ? 'image'
    : target.videoMessage
    ? 'video'
    : target.audioMessage
    ? 'audio'
    : null;

  if (!mediaType) {
    return sock.sendMessage(
      chatId,
      { text: "Couldn't find view-once media in that message — it may be too old to recover." },
      { quoted: msg }
    );
  }

  const fakeMsg = {
    key: { remoteJid: chatId, id: stanzaId, fromMe: false },
    message: target,
  };

  const buffer = await downloadToBuffer(sock, fakeMsg);

  if (mediaType === 'image') {
    await sock.sendMessage(
      chatId,
      { image: buffer, caption: target.imageMessage.caption || '' },
      { quoted: msg }
    );
  } else if (mediaType === 'video') {
    await sock.sendMessage(
      chatId,
      { video: buffer, caption: target.videoMessage.caption || '' },
      { quoted: msg }
    );
  } else {
    await sock.sendMessage(
      chatId,
      { audio: buffer, mimetype: target.audioMessage.mimetype || 'audio/ogg; codecs=opus', ptt: true },
      { quoted: msg }
    );
  }
}

// .pp — reply to a photo to set it as your profile picture
async function cmdPp({ sock, msg }) {
  const chatId = msg.key.remoteJid;
  const contextInfo = msg.message?.extendedTextMessage?.contextInfo;
  const quoted = contextInfo?.quotedMessage;

  if (!quoted?.imageMessage) {
    return sock.sendMessage(
      chatId,
      { text: 'Reply to a photo with .pp to set it as your profile picture.' },
      { quoted: msg }
    );
  }

  const fakeMsg = {
    key: { remoteJid: chatId, id: contextInfo.stanzaId, fromMe: false },
    message: quoted,
  };

  const buffer = await downloadToBuffer(sock, fakeMsg);
  const resized = await sharp(buffer).resize(640, 640, { fit: 'cover' }).jpeg({ quality: 90 }).toBuffer();

  await sock.updateProfilePicture(sock.user.id, resized);
  await sock.sendMessage(chatId, { text: '✅ Profile picture updated.' }, { quoted: msg });
}

// .kick — reply to, or @mention, a group member to remove them
async function cmdKick({ sock, msg }) {
  const chatId = msg.key.remoteJid;

  if (!chatId.endsWith('@g.us')) {
    return sock.sendMessage(chatId, { text: 'This command only works in groups.' }, { quoted: msg });
  }

  const contextInfo = msg.message?.extendedTextMessage?.contextInfo;
  const mentioned = contextInfo?.mentionedJid || [];
  const repliedTo = contextInfo?.participant;

  const targets = mentioned.length ? mentioned : repliedTo ? [repliedTo] : [];

  if (!targets.length) {
    return sock.sendMessage(
      chatId,
      { text: 'Reply to, or @mention, the member(s) you want to remove with .kick' },
      { quoted: msg }
    );
  }

  try {
    await sock.groupParticipantsUpdate(chatId, targets, 'remove');
    await sock.sendMessage(chatId, { text: `✅ Removed ${targets.length} member(s).` }, { quoted: msg });
  } catch (err) {
    await sock.sendMessage(
      chatId,
      { text: "❌ Couldn't remove member(s) — make sure the bot's account is a group admin." },
      { quoted: msg }
    );
  }
}

// .block / .unblock
function resolveBlockTarget({ msg, args }) {
  const contextInfo = msg.message?.extendedTextMessage?.contextInfo;
  if (contextInfo?.participant) return contextInfo.participant;
  if (contextInfo?.mentionedJid?.[0]) return contextInfo.mentionedJid[0];
  if (args?.[0]) {
    const digits = args[0].replace(/\D/g, '');
    if (digits) return `${digits}@s.whatsapp.net`;
  }
  return null;
}

async function cmdBlock({ sock, msg, args }) {
  const chatId = msg.key.remoteJid;
  const target = resolveBlockTarget({ msg, args });

  if (!target) {
    return sock.sendMessage(
      chatId,
      { text: 'Reply to a message from the person, or use .block <number>' },
      { quoted: msg }
    );
  }

  await sock.updateBlockStatus(target, 'block');
  await sock.sendMessage(chatId, { text: `🚫 Blocked ${target.split('@')[0]}` }, { quoted: msg });
}

async function cmdUnblock({ sock, msg, args }) {
  const chatId = msg.key.remoteJid;
  const target = resolveBlockTarget({ msg, args });

  if (!target) {
    return sock.sendMessage(
      chatId,
      { text: 'Reply to a message from the person, or use .unblock <number>' },
      { quoted: msg }
    );
  }

  await sock.updateBlockStatus(target, 'unblock');
  await sock.sendMessage(chatId, { text: `✅ Unblocked ${target.split('@')[0]}` }, { quoted: msg });
}

// .delete — reply to a message you sent to delete it for everyone
async function cmdDelete({ sock, msg }) {
  const chatId = msg.key.remoteJid;
  const contextInfo = msg.message?.extendedTextMessage?.contextInfo;
  const stanzaId = contextInfo?.stanzaId;
  const participant = contextInfo?.participant;

  if (!stanzaId) {
    return sock.sendMessage(
      chatId,
      { text: 'Reply to a message you sent with .delete to delete it for everyone.' },
      { quoted: msg }
    );
  }

  const key = {
    remoteJid: chatId,
    fromMe: participant ? participant === sock.user.id : true,
    id: stanzaId,
    participant: chatId.endsWith('@g.us') ? participant : undefined,
  };

  try {
    await sock.sendMessage(chatId, { delete: key });
  } catch (err) {
    await sock.sendMessage(
      chatId,
      { text: "❌ Couldn't delete that message (you can only delete messages you sent)." },
      { quoted: msg }
    );
  }
}

// .save <number> <name> — save a contact locally and share it as a vCard
const CONTACTS_FILE = path.join(__dirname, 'data', 'contacts.json');

function loadContacts() {
  try {
    return fs.readJsonSync(CONTACTS_FILE);
  } catch {
    return {};
  }
}

function saveContacts(data) {
  fs.outputJsonSync(CONTACTS_FILE, data, { spaces: 2 });
}

async function cmdSave({ sock, msg, args }) {
  const chatId = msg.key.remoteJid;
  const contextInfo = msg.message?.extendedTextMessage?.contextInfo;
  const quotedContact = contextInfo?.quotedMessage?.contactMessage;

  let number;
  let name;

  if (quotedContact) {
    const match = quotedContact.vcard?.match(/waid=(\d+)/);
    number = match?.[1];
    name = args.join(' ') || quotedContact.displayName || number;
  } else if (args.length >= 1) {
    number = args[0].replace(/\D/g, '');
    name = args.slice(1).join(' ') || number;
  }

  if (!number) {
    return sock.sendMessage(
      chatId,
      { text: 'Usage: .save <number> <name>, or reply to a shared contact with .save <name>' },
      { quoted: msg }
    );
  }

  const contacts = loadContacts();
  contacts[number] = { name, savedAt: new Date().toISOString() };
  saveContacts(contacts);

  const vcard = `BEGIN:VCARD\nVERSION:3.0\nFN:${name}\nTEL;type=CELL;waid=${number}:+${number}\nEND:VCARD`;

  await sock.sendMessage(
    chatId,
    { contacts: { displayName: name, contacts: [{ vcard }] } },
    { quoted: msg }
  );
  await sock.sendMessage(chatId, { text: `✅ Saved ${name} (${number})` });
}

// .sticker — image/video <-> sticker conversion
async function addStickerMetadata(webpBuffer, packName, author) {
  if (typeof webpmux.Image.initLib === 'function') {
    await webpmux.Image.initLib();
  }

  const img = new webpmux.Image();
  await img.load(webpBuffer);

  const json = {
    'sticker-pack-id': `bot-${Date.now()}`,
    'sticker-pack-name': packName,
    'sticker-pack-publisher': author,
    emojis: ['🤖'],
  };
  const jsonBuffer = Buffer.from(JSON.stringify(json), 'utf8');

  // Standard WebP EXIF chunk header WhatsApp expects for sticker metadata.
  const exifHeader = Buffer.from([
    0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x41, 0x57,
    0x07, 0x00, 0x00, 0x00, 0x00, 0x00, 0x16, 0x00, 0x00, 0x00,
  ]);
  const exifData = Buffer.concat([exifHeader, jsonBuffer]);
  exifData.writeUIntLE(jsonBuffer.length, 14, 4);

  img.exif = exifData;
  return img.save(null);
}

async function imageToSticker(buffer) {
  const webp = await sharp(buffer)
    .resize(512, 512, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .webp()
    .toBuffer();
  return addStickerMetadata(webp, config.stickerPackName, config.stickerAuthor);
}

async function videoToSticker(buffer) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sticker-'));
  const inputPath = path.join(tmpDir, 'input.mp4');
  const outputPath = path.join(tmpDir, 'output.webp');
  fs.writeFileSync(inputPath, buffer);

  try {
    await new Promise((resolve, reject) => {
      ffmpeg(inputPath)
        .outputOptions([
          '-vcodec', 'libwebp',
          '-vf', 'fps=15,scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000',
          '-loop', '0',
          '-preset', 'default',
          '-an',
          '-vsync', '0',
          '-t', '6',
          '-pix_fmt', 'yuva420p',
          '-quality', '75',
        ])
        .toFormat('webp')
        .save(outputPath)
        .on('end', resolve)
        .on('error', reject);
    });

    const webpBuffer = fs.readFileSync(outputPath);
    return await addStickerMetadata(webpBuffer, config.stickerPackName, config.stickerAuthor);
  } finally {
    fs.removeSync(tmpDir);
  }
}

async function stickerToImage(buffer) {
  return sharp(buffer).png().toBuffer();
}

async function cmdSticker({ sock, msg }) {
  const chatId = msg.key.remoteJid;
  const contextInfo = msg.message?.extendedTextMessage?.contextInfo;
  const quoted = contextInfo?.quotedMessage;

  const type = quoted?.imageMessage
    ? 'image'
    : quoted?.videoMessage
    ? 'video'
    : quoted?.stickerMessage
    ? 'sticker'
    : msg.message.imageMessage
    ? 'image'
    : msg.message.videoMessage
    ? 'video'
    : null;

  if (!type) {
    return sock.sendMessage(
      chatId,
      { text: 'Reply to (or send with caption) an image or short video with .sticker' },
      { quoted: msg }
    );
  }

  const target = quoted || msg.message;
  const stanzaId = quoted ? contextInfo.stanzaId : msg.key.id;
  const fakeMsg = { key: { remoteJid: chatId, id: stanzaId, fromMe: false }, message: target };
  const buffer = await downloadToBuffer(sock, fakeMsg);

  try {
    if (type === 'sticker') {
      const img = await stickerToImage(buffer);
      await sock.sendMessage(chatId, { image: img, caption: 'Here you go!' }, { quoted: msg });
    } else if (type === 'image') {
      const webp = await imageToSticker(buffer);
      await sock.sendMessage(chatId, { sticker: webp }, { quoted: msg });
    } else {
      const webp = await videoToSticker(buffer);
      await sock.sendMessage(chatId, { sticker: webp }, { quoted: msg });
    }
  } catch (err) {
    console.error('Sticker conversion failed:', err);
    await sock.sendMessage(chatId, { text: '❌ Sticker conversion failed.' }, { quoted: msg });
  }
}

// .help
async function cmdHelp({ sock, msg }) {
  const chatId = msg.key.remoteJid;
  const text = `*Commands* (owner only)

.sticker – image/video <-> sticker
.pic – reply to a sticker to get the image/video back
.vo – reply to view-once media to reveal it
.pp – reply to a photo to set it as your profile picture
.save <number> <name> – save a contact
.kick / .promote / .demote – reply to or @mention a member (bot must be admin)
.lock / .unlock – restrict / allow everyone to talk in the group
.setname <name> – change group name
.setdesc <desc> – change group description
.seticon – reply to a photo to change the group icon
.tagall [message] – mention all members
.block / .unblock – reply or ".block <number>"
.delete – reply to a message you sent to delete it
.savestat <number> – re-send a contact's latest status the bot has seen
.jid – show this chat's ID
.help – show this message`;
  await sock.sendMessage(chatId, { text }, { quoted: msg });
}

// .jid
async function cmdJid({ sock, msg }) {
  await sock.sendMessage(msg.key.remoteJid, { text: `This chat's JID: ${msg.key.remoteJid}` }, { quoted: msg });
}

// .pic — sticker -> image/video
async function stickerToVideo(buffer) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sticker-video-'));
  const inputPath = path.join(tmpDir, 'input.webp');
  const outputPath = path.join(tmpDir, 'output.mp4');
  fs.writeFileSync(inputPath, buffer);
  try {
    await new Promise((resolve, reject) => {
      ffmpeg(inputPath)
        .outputOptions(['-pix_fmt', 'yuv420p'])
        .toFormat('mp4')
        .save(outputPath)
        .on('end', resolve)
        .on('error', reject);
    });
    return fs.readFileSync(outputPath);
  } finally {
    fs.removeSync(tmpDir);
  }
}

async function cmdPic({ sock, msg }) {
  const chatId = msg.key.remoteJid;
  const contextInfo = msg.message?.extendedTextMessage?.contextInfo;
  const quoted = contextInfo?.quotedMessage;

  if (!quoted?.stickerMessage) {
    return sock.sendMessage(chatId, { text: 'Reply to a sticker with .pic to convert it back to an image/video.' }, { quoted: msg });
  }

  const fakeMsg = { key: { remoteJid: chatId, id: contextInfo.stanzaId, fromMe: false }, message: quoted };
  const buffer = await downloadToBuffer(sock, fakeMsg);

  if (quoted.stickerMessage.isAnimated) {
    const mp4 = await stickerToVideo(buffer);
    await sock.sendMessage(chatId, { video: mp4 }, { quoted: msg });
  } else {
    const png = await stickerToImage(buffer);
    await sock.sendMessage(chatId, { image: png }, { quoted: msg });
  }
}

// .promote / .demote
async function cmdPromoteDemote({ sock, msg, text }) {
  const chatId = msg.key.remoteJid;
  if (!chatId.endsWith('@g.us')) {
    return sock.sendMessage(chatId, { text: 'This command only works in groups.' }, { quoted: msg });
  }
  const isPromote = text.startsWith(config.prefix + 'promote');
  const action = isPromote ? 'promote' : 'demote';
  const contextInfo = msg.message?.extendedTextMessage?.contextInfo;
  const mentioned = contextInfo?.mentionedJid || [];
  const repliedTo = contextInfo?.participant;
  const targets = mentioned.length ? mentioned : repliedTo ? [repliedTo] : [];

  if (!targets.length) {
    return sock.sendMessage(chatId, { text: `Reply to, or @mention, the member(s) you want to ${action} with .${action}` }, { quoted: msg });
  }
  try {
    await sock.groupParticipantsUpdate(chatId, targets, action);
    await sock.sendMessage(chatId, { text: `✅ ${isPromote ? 'Promoted' : 'Demoted'} ${targets.length} member(s).` }, { quoted: msg });
  } catch (err) {
    await sock.sendMessage(chatId, { text: "❌ Couldn't update member(s) — make sure the bot's account is a group admin." }, { quoted: msg });
  }
}

// .lock / .unlock
async function cmdLockUnlock({ sock, msg, text }) {
  const chatId = msg.key.remoteJid;
  if (!chatId.endsWith('@g.us')) {
    return sock.sendMessage(chatId, { text: 'This command only works in groups.' }, { quoted: msg });
  }
  const lock = text.startsWith(config.prefix + 'lock');
  try {
    await sock.groupSettingUpdate(chatId, lock ? 'announcement' : 'not_announcement');
    await sock.sendMessage(chatId, { text: lock ? '🔒 Group locked — only admins can talk.' : '🔓 Group unlocked — everyone can talk.' }, { quoted: msg });
  } catch (err) {
    await sock.sendMessage(chatId, { text: `❌ Couldn't ${lock ? 'lock' : 'unlock'} the group.` }, { quoted: msg });
  }
}

// .setname
async function cmdSetname({ sock, msg, args }) {
  const chatId = msg.key.remoteJid;
  if (!chatId.endsWith('@g.us')) {
    return sock.sendMessage(chatId, { text: 'This command only works in groups.' }, { quoted: msg });
  }
  const name = args.join(' ');
  if (!name) {
    return sock.sendMessage(chatId, { text: 'Usage: .setname <new group name>' }, { quoted: msg });
  }
  try {
    await sock.groupUpdateSubject(chatId, name);
    await sock.sendMessage(chatId, { text: `📛 Group name set to "${name}".` }, { quoted: msg });
  } catch (err) {
    await sock.sendMessage(chatId, { text: "❌ Couldn't change group name." }, { quoted: msg });
  }
}

// .setdesc
async function cmdSetdesc({ sock, msg, args }) {
  const chatId = msg.key.remoteJid;
  if (!chatId.endsWith('@g.us')) {
    return sock.sendMessage(chatId, { text: 'This command only works in groups.' }, { quoted: msg });
  }
  const desc = args.join(' ');
  if (!desc) {
    return sock.sendMessage(chatId, { text: 'Usage: .setdesc <new group description>' }, { quoted: msg });
  }
  try {
    await sock.groupUpdateDescription(chatId, desc);
    await sock.sendMessage(chatId, { text: '📝 Group description updated.' }, { quoted: msg });
  } catch (err) {
    await sock.sendMessage(chatId, { text: "❌ Couldn't change group description." }, { quoted: msg });
  }
}

// .seticon
async function cmdSeticon({ sock, msg }) {
  const chatId = msg.key.remoteJid;
  if (!chatId.endsWith('@g.us')) {
    return sock.sendMessage(chatId, { text: 'This command only works in groups.' }, { quoted: msg });
  }
  const contextInfo = msg.message?.extendedTextMessage?.contextInfo;
  const quoted = contextInfo?.quotedMessage;
  if (!quoted?.imageMessage) {
    return sock.sendMessage(chatId, { text: 'Reply to a photo with .seticon to change the group icon.' }, { quoted: msg });
  }
  const fakeMsg = { key: { remoteJid: chatId, id: contextInfo.stanzaId, fromMe: false }, message: quoted };
  const buffer = await downloadToBuffer(sock, fakeMsg);
  const resized = await sharp(buffer).resize(640, 640, { fit: 'cover' }).jpeg({ quality: 90 }).toBuffer();
  await sock.updateProfilePicture(chatId, resized);
  await sock.sendMessage(chatId, { text: '🖼️ Group icon updated.' }, { quoted: msg });
}

// .tagall
async function cmdTagall({ sock, msg, args }) {
  const chatId = msg.key.remoteJid;
  if (!chatId.endsWith('@g.us')) {
    return sock.sendMessage(chatId, { text: 'This command only works in groups.' }, { quoted: msg });
  }
  try {
    const meta = await sock.groupMetadata(chatId);
    const mentions = meta.participants.map((p) => p.id);
    const text = `📢 *@${meta.participants.length} members*` + (args.length ? `\n\n${args.join(' ')}` : '');
    await sock.sendMessage(chatId, { text, mentions }, { quoted: msg });
  } catch (err) {
    await sock.sendMessage(chatId, { text: "❌ Couldn't tag members." }, { quoted: msg });
  }
}

// .savestat
async function cmdSavestat({ sock, msg, args }) {
  const chatId = msg.key.remoteJid;
  const number = (args[0] || '').replace(/\D/g, '');
  if (!number) {
    return sock.sendMessage(chatId, { text: 'Usage: .savestat <number> — re-sends a status the bot has seen.' }, { quoted: msg });
  }
  const cached = getRecentStatus(`${number}@s.whatsapp.net`);
  if (!cached) {
    return sock.sendMessage(chatId, { text: 'No recent status cached for that number.' }, { quoted: msg });
  }
  const m = cached.message || {};
  const type = m.imageMessage ? 'image' : m.videoMessage ? 'video' : m.audioMessage ? 'audio' : null;
  if (!type) {
    return sock.sendMessage(chatId, { text: 'That status was text-only or unsupported.' }, { quoted: msg });
  }
  const buffer = await downloadToBuffer(sock, cached);
  if (type === 'image') await sock.sendMessage(chatId, { image: buffer }, { quoted: msg });
  else if (type === 'video') await sock.sendMessage(chatId, { video: buffer }, { quoted: msg });
  else await sock.sendMessage(chatId, { audio: buffer, ptt: true }, { quoted: msg });
}

const commands = {
  help: cmdHelp,
  jid: cmdJid,
  vo: cmdVo,
  pp: cmdPp,
  pic: cmdPic,
  kick: cmdKick,
  promote: cmdPromoteDemote,
  demote: cmdPromoteDemote,
  lock: cmdLockUnlock,
  unlock: cmdLockUnlock,
  setname: cmdSetname,
  setdesc: cmdSetdesc,
  seticon: cmdSeticon,
  tagall: cmdTagall,
  sticker: cmdSticker,
  block: cmdBlock,
  unblock: cmdUnblock,
  delete: cmdDelete,
  save: cmdSave,
  savestat: cmdSavestat,
};

// ---------------------------------------------------------------------------
// Message handling — command routing, auto status view, anti-delete
// ---------------------------------------------------------------------------

function extractText(message) {
  if (!message) return '';
  return (
    message.conversation ||
    message.extendedTextMessage?.text ||
    message.imageMessage?.caption ||
    message.videoMessage?.caption ||
    ''
  );
}

async function resendMessage(sock, chatId, original) {
  const message = original.message;
  const type = Object.keys(message)[0];

  switch (type) {
    case 'conversation':
      return sock.sendMessage(chatId, { text: message.conversation });
    case 'extendedTextMessage':
      return sock.sendMessage(chatId, { text: message.extendedTextMessage.text });
    case 'imageMessage': {
      const buffer = await downloadToBuffer(sock, original);
      return sock.sendMessage(chatId, { image: buffer, caption: message.imageMessage.caption || '' });
    }
    case 'videoMessage': {
      const buffer = await downloadToBuffer(sock, original);
      return sock.sendMessage(chatId, { video: buffer, caption: message.videoMessage.caption || '' });
    }
    case 'audioMessage': {
      const buffer = await downloadToBuffer(sock, original);
      return sock.sendMessage(chatId, {
        audio: buffer,
        mimetype: message.audioMessage.mimetype,
        ptt: message.audioMessage.ptt,
      });
    }
    case 'stickerMessage': {
      const buffer = await downloadToBuffer(sock, original);
      return sock.sendMessage(chatId, { sticker: buffer });
    }
    default:
      return sock.sendMessage(chatId, { text: `[Deleted message of type "${type}" couldn't be restored]` });
  }
}

async function handleRevoke(sock, msg) {
  const revokedKey = msg.message.protocolMessage.key;
  if (!revokedKey) return;

  const original = store.get(revokedKey.remoteJid, revokedKey.id);
  if (!original) return;

  const chatId = config.antiDeleteMode === 'owner-dm' ? sock.user.id : msg.key.remoteJid;
  const who = original.pushName || original.key.participant || original.key.remoteJid || 'unknown';

  try {
    await sock.sendMessage(chatId, { text: `🗑️ *Deleted message restored* (from ${who})` });
    await resendMessage(sock, chatId, original);
  } catch (err) {
    console.error('Failed to restore deleted message:', err.message);
  }
}

function isAuthorized(msg) {
  if (msg.key.fromMe) return true;
  const senderNumber = (msg.key.participant || msg.key.remoteJid || '').split('@')[0];
  return config.ownerNumbers.includes(senderNumber);
}

async function handleMessagesUpsert(sock, { messages }) {
  for (const msg of messages) {
    try {
      if (!msg.message) continue;

      store.save(msg);

      if (msg.key.remoteJid === 'status@broadcast') {
        if (!msg.key.fromMe) {
          await sock.readMessages([msg.key]);
          cacheStatus(msg);
        }
        continue;
      }

      if (msg.message.protocolMessage?.type === 'REVOKE') {
        await handleRevoke(sock, msg);
        continue;
      }

      const text = extractText(msg.message).trim();
      if (!text.startsWith(config.prefix)) continue;
      if (!isAuthorized(msg)) continue;

      const [cmdRaw, ...args] = text.slice(config.prefix.length).trim().split(/\s+/);
      const cmd = cmdRaw.toLowerCase();
      const handler = commands[cmd];

      if (handler) await handler({ sock, msg, args, text });
    } catch (err) {
      console.error('Error handling message:', err);
    }
  }
}

// ---------------------------------------------------------------------------
// Connection — pairing-code (phone number) login, env var only
// ---------------------------------------------------------------------------

async function startBot() {
  const { state, saveCreds } = await useMultiFileAuthState(config.sessionDir);

  const sock = makeWASocket({
    auth: state,
    logger,
    browser: Browsers.ubuntu('Chrome'),
  });

  if (!sock.authState.creds.registered) {
    const phoneNumber = (process.env.PHONE_NUMBER || '').replace(/\D/g, '');
    if (!phoneNumber) {
      console.error('❌ Set the PHONE_NUMBER env var to your WhatsApp number (digits only).');
      process.exit(1);
    }

    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(phoneNumber);
        console.log(`\nYour pairing code: ${code}\n`);
        console.log(
          'On your phone: WhatsApp → Settings → Linked Devices → Link a Device → ' +
            '"Link with phone number instead" → enter this code.\n'
        );
      } catch (err) {
        console.error('Failed to request pairing code — check the number and try again:', err.message);
      }
    }, 3000);
  }

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect } = update;

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error instanceof Boom ? lastDisconnect.error.output?.statusCode : null;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      console.log(
        'Connection closed.',
        shouldReconnect ? 'Reconnecting…' : 'Logged out — delete the session folder and restart to re-link.'
      );
      if (shouldReconnect) startBot();
    } else if (connection === 'open') {
      console.log('✅ Connected to WhatsApp as', sock.user?.id);
    }
  });

  sock.ev.on('messages.upsert', (m) => handleMessagesUpsert(sock, m));

  return sock;
}

process.on('uncaughtException', (err) => console.error('Uncaught exception:', err));
process.on('unhandledRejection', (err) => console.error('Unhandled rejection:', err));

startBot().catch((err) => {
  console.error('Fatal error starting bot:', err);
  process.exit(1);
});
