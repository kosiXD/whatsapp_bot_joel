# Personal WhatsApp Bot

A personal WhatsApp automation bot built with [Baileys](https://github.com/WhiskeySockets/Baileys),
linked to your account via a **phone number pairing code** instead of
scanning a QR code.

## Features

- Auto-views contacts' statuses
- `.vo` — reply to a view-once photo/video/voice note to reveal it
- `.pp` — reply to a photo to set it as your profile picture
- Auto-restores messages/media that someone deletes for everyone
- `.kick` — reply to or @mention a group member to remove them (bot account must be a group admin)
- `.sticker` — reply to an image/video to make a sticker, or reply to a sticker to get it back as an image
- `.block` / `.unblock` — reply to a message, @mention, or pass a number
- `.delete` — reply to a message you sent to delete it for everyone
- `.save <number> <name>` — save a contact locally and share it as a vCard

By default, only the linked account itself (messages marked `fromMe`) can
issue commands, so people messaging the bot can't trigger them. You can add
extra trusted numbers via `OWNER_NUMBERS` in `.env`.

## Setup

1. Install Node.js 18+.
2. Install dependencies:
   ```
   npm install
   ```
3. Copy the example env file (all values are optional — sensible defaults are built in):
   ```
   cp .env.example .env
   ```
4. Start the bot:
   ```
   npm start
   ```
5. If `PHONE_NUMBER` isn't set in `.env`, you'll be prompted for it in the
   terminal. A pairing code will then be printed, e.g. `ABCD-1234`.
6. On your phone: **WhatsApp → Settings → Linked Devices → Link a Device →
   "Link with phone number instead"** → enter the code.
7. Once linked, credentials are saved to the `auth_info_baileys/` folder, so
   you won't need to re-pair on future restarts. Delete that folder to force
   a fresh link.

## Project layout

```
index.js    everything — config, logger, the message store, media download
            helper, all commands, message routing, and the pairing-code
            connection logic, organized into clearly commented sections
data/       contacts.json and message-store.json get created here at runtime
```

## Notes and caveats

- **Unofficial library.** Baileys implements WhatsApp's multi-device web
  protocol; it isn't WhatsApp's official Business API. This is standard
  practice for personal bots like this one, but WhatsApp's Terms of Service
  don't sanction third-party clients, and accounts using them are
  occasionally flagged or restricted — keep that in mind before linking
  your primary number.
- **`.vo` and anti-delete depend on the bot having been running** when the
  original message came in — they cache messages as they arrive, so nothing
  sent before the bot was online (or evicted from the 5,000-message cache)
  can be recovered.
- **Video stickers** need ffmpeg, bundled automatically via `ffmpeg-static`
  — no separate system install required. This is the least-tested part of
  the code (I couldn't run a live end-to-end test while building it), so if
  a particular video's format trips it up, share the ffmpeg error and it's
  an easy fix.
- Keep the `auth_info_baileys/` folder private — it holds your session
  credentials and is equivalent to being logged into your account.
- If `npm install` complains about a version, `npm install @whiskeysockets/baileys@latest`
  will pull the current release.
