<!-- coderabbit-ai-generated:v1 -->

# XX Bot

## Music

Use `,help Music` to open the three Music pages. Join a regular Discord voice channel, then use `,play` with an audio attachment on the same message. You can also paste a direct HTTPS link to an approved audio file. The Music commands follow the server's configured prefix.

Queue: `play`, `queue`, `remove`, `move`, `shuffle`, `clearqueue`. Playback: `nowplaying`, `pause`, `resume`, `skip`, `stop`, `loop`, `volume`. Connection: `join`, `leave`.

The queue holds up to 50 upcoming tracks. Each track plays for up to 30 minutes. The bot leaves after two minutes without a track or without anyone listening. The voice controls require you to be in the bot's channel. `,queue` and `,nowplaying` can be read from any text channel where the bot can reply.

### Hosting

Use Node.js 22.12 or newer and install FFmpeg so `ffmpeg` is on the process's PATH. Install dependencies with `npm ci`, set `TOKEN`, then run `npm start`. For Music, grant the bot **Connect** and **Speak** in the voice channel and **Attach Files** where it replies. The bot must be able to reach Discord's voice servers over UDP.

Discord audio attachments work by default. To allow direct audio from a server you trust, set `MUSIC_AUDIO_HOSTS` to its exact hostname, or use a comma separated list. For example, `MUSIC_AUDIO_HOSTS=audio.example.com,media.example.org`. The hosts must serve the audio over HTTPS without redirects. Links to pages such as YouTube or Spotify and external playlists are unsupported.

Run `npm test` to verify the audio decoding path and command registration locally. The tests need FFmpeg and do not require a Discord bot token.
