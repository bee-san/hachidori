# Kokoro pronunciation

Settings → Audio can use [Kokoro-82M](https://huggingface.co/hexgrad/Kokoro-82M) as a pronunciation source. Kokoro runs on a local speech server, not in the browser: the browser build of Kokoro has no Japanese phonemizer, so Hachidori asks an OpenAI-compatible server such as [Kokoro-FastAPI](https://github.com/remsky/Kokoro-FastAPI) instead. It runs on a CPU; no graphics card is needed.

## Set up

1. Start the server, for example with Docker:

   ```sh
   docker run -p 8880:8880 ghcr.io/remsky/kokoro-fastapi-cpu:latest
   ```

2. In Settings → Audio, choose **Add source** and set **Source type** to **Kokoro: reading** or **Kokoro: term**. The server URL fills in as `http://127.0.0.1:8880`.
3. Leave **Kokoro voice** empty to use the profile language's default voice, or enter any voice the server lists at `/v1/audio/voices`, such as `jf_alpha`, `jf_gongitsune` or `jm_kumo` for Japanese. A weighted mix such as `jf_alpha(2)+jf_nezumi(1)` also works on Kokoro-FastAPI.
4. Press **Test**.

## Behaviour

- **Kokoro: reading** speaks the kana reading, which avoids a wrong kanji reading; **Kokoro: term** speaks the written word, which can keep the server's pitch accent for compounds.
- Each request is `POST {server}/v1/audio/speech` with `{ model: "kokoro", input, voice, response_format: "mp3", stream: false }`. The server URL may also name the speech endpoint itself.
- The spoken audio is an ordinary downloadable recording, so it plays in the popup and overlay and fills `{audio}` in Anki notes.
- Default voices: Japanese `jf_alpha`, Chinese `zf_xiaobei`, English `af_heart`, Spanish `ef_dora`, French `ff_siwis`, Hindi `hf_alpha`, Italian `if_sara`, Portuguese `pf_dora`. A profile in another language needs a voice entered.
