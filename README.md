# flm

A small Bun dashboard for the native FastFlowLM NPU server, with a React 19 and Tailwind CSS 4 client. No Python, containers, or separate frontend server.

## Dashboard

Requires Bun, the native `flm` executable (FLM 1.0.15 or later, for `/health`) on `PATH` ([Installing FLM](#installing-flm)) and the [fabric clock helper](#gpu-and-npu-together). Install dependencies once with `bun install`, then run from this repository:

```bash
bun run start
```

Open **http://127.0.0.1:9097**, or use the [desktop app](#desktop-app). Choose a downloaded model to preload, or select **No preload** to load the model named by the first API request. `qwen4-dflash2:35b-a3b` is preselected while it is installed. Choose the context allowance and click **Start server**. Logs refresh every second, with an optional auto-follow view. **Stop** terminates only the FLM process started by this dashboard.

The default settings match the Pi example: each model's default context (128K for Qwen4), original image resolution, CORS disabled, and the API at `http://127.0.0.1:52625/v1`. A context override applies to every model subsequently loaded; FLM 1.0.16 accepted 256K for Qwen4 without a warning although its documented maximum is 128K. Match Pi's `contextWindow` to the actual server allowance. Preloading does not lock the server to that model; API requests can switch models.

The preload selector shows installed conversational models. Use **Refresh models** after a download. The model storage root is inherited from `FLM_MODEL_PATH`, falling back to `~/models/flm`. FLM stores weights under its `models/` subdirectory. Native-audio conversational models remain eligible for preload. Standalone speech-to-text models (Parakeet, Whisper, R2T2, Cohere Transcribe), which the [Dictation](#live-dictation) page uses, decision models (`d3`, `d1-omni`, which FLM serves with `--decision`), and embedding models are separate types, classified by the labels in `flm list --json`.

**Startup hang on older FLM:** FLM opens the API port before a preload finishes loading; requests sent in that window wait and are answered once the model is loaded. Up to at least 1.0.14, a client that gave up on a connection during that time left the server unable to accept any more ([ROCm/FastFlowLM#762](https://github.com/ROCm/FastFlowLM/issues/762)). The issue's SIGSTOP/reset/SIGCONT repro, run on 2026-12-22, hangs 1.0.9 and 1.0.14 on the first cycle but passes three cycles on both 1.0.16 and 1.0.17; 1.0.15 was not tested. The issue is still open and its proposed fix ([#1120](https://github.com/ROCm/FastFlowLM/pull/1120)) was closed unmerged, so the release notes do not confirm the fix. The dashboard's readiness check never gives up on a connection, so it works on the affected versions too.

Closing the browser tab leaves the managed server running. **Ctrl+C in the Bun terminal stops both the dashboard and its managed FLM process**, escalating to SIGKILL after 10 seconds if necessary. An API port already used by another process is shown as external; the dashboard refuses to start another server and never stops that process. Logs are volatile, capped at 131,072 characters, and reset on each start. Since FLM 1.0.14 the server logs one summary line per request instead of request and reply text, unless `FLM_LOG_CONTENT=1` or `FLM_LOG_RAW_OUTPUT=1` is set in the dashboard's environment; with those set, logs include prompts, so do not publish them unredacted. Ready means FLM's `/health` endpoint answered after startup, not continuous health monitoring or validated inference. Once ready, the dashboard watches process exit rather than filling FLM's logs with health requests.

Both listeners are loopback-only. Controls check Host, Origin, and browser fetch-site headers, borrowing the security approach and compact log/control layout from the sibling `strix-halo-inference` dashboard. There is no authentication against other local processes or users. Do not expose or tunnel this control interface to an untrusted network. Metrics collection and container controls from that reference are deliberately not included.

The default dashboard port is 9097; the sibling `strix-halo-inference` monitoring uses 9098 for its NPU exporter. To choose a different port:

```bash
env DASHBOARD_PORT=9096 bun run start
```

## Installing FLM

FLM is upstream's portable build, not a distribution package. Repository updates kept breaking the package: Boost 1.93 removed the library version `flm` was built against, and the repositories' XRT 2.25 does not fit their own NPU driver plugin. The portable build brings its own XRT, plugin and Boost, and otherwise needs only common system libraries. On 2026-12-24 version 1.0.17 matched the package in speed and gave identical replies.

Each version has its own directory, and a link on `PATH` selects one:

```text
~/.local/share/flm/versions/1.0.17/      # the unpacked release
~/.local/bin/flm -> ../share/flm/versions/1.0.17/flm
```

To install or update, take the version and the SHA-256 of `fastflowlm_<version>_linux.tar.gz` from the [release page](https://github.com/ROCm/FastFlowLM/releases). The archive has no top-level directory.

```bash
env version=1.0.17 sha256=476fb9b4c6ad3c24f318424fb8769ba1fac0da155e4239d31928c1c013b27045 bash -euc '
  mkdir -p ~/.local/share/flm/versions ~/.local/bin
  cd ~/.local/share/flm/versions
  curl -fLO "https://github.com/ROCm/FastFlowLM/releases/download/v$version/fastflowlm_${version}_linux.tar.gz"
  echo "$sha256  fastflowlm_${version}_linux.tar.gz" | sha256sum -c
  mkdir "$version"
  tar -xzf "fastflowlm_${version}_linux.tar.gz" -C "$version"
  ln -sfn "../share/flm/versions/$version/flm" ~/.local/bin/flm
  rm "fastflowlm_${version}_linux.tar.gz"'
```

A running server keeps its version until it is restarted. To go back, point the link at the older directory. Do not use the `HRX_` archives: they have no speculative decoding, which the default model relies on. The `system-dashboard` repository's machine setup installs FLM the same way on a new machine, and its `.scratch/update-tracker/issues/01-flm-releases.md` plans the update check.

### System XRT

FLM does not use the system's XRT. It stays installed for `xrt-smi` ([NPU power mode](#npu-power-mode)), as Halogen's fallback, and for other programs that link to it. The repositories' `xrt-plugin-amdxdna` 1:2.21.75 cannot load with their `xrt` 2.25 (undefined symbol `xrt_core::elf_int::get_partition_size`, [amd/xdna-driver#1806](https://github.com/amd/xdna-driver/issues/1806)), so the plugin is built from [`packaging/xrt-plugin-amdxdna`](packaging/xrt-plugin-amdxdna/PKGBUILD), a copy of the recipe in [Arch merge request 5](https://gitlab.archlinux.org/archlinux/packaging/packages/xrt-plugin-amdxdna/-/merge_requests/5). It builds in a container in about two minutes, because it needs ROCm packages that do not belong on the host:

```bash
mkdir -p out && podman run --rm -v "$PWD/packaging/xrt-plugin-amdxdna:/recipe:ro" -v "$PWD/out:/out" docker.io/library/archlinux:base-devel bash -euc '
  pacman -Syu --noconfirm --needed git cmake ninja rapidjson boost python python-markdown pybind11 linux-headers rocm-opencl-runtime jq xrt
  useradd -m build && cp /recipe/PKGBUILD /home/build && cd /home/build
  su build -c "makepkg --nodeps" && cp xrt-plugin-amdxdna-2*.zst /out'
sudo pacman -U out/xrt-plugin-amdxdna-2:1.8-1-x86_64.pkg.tar.zst
xrt-smi examine     # must list the NPU
```

The package accepts only `xrt` 2.25. Once the repositories carry 2.26, `pacman -Syu` stops with a dependency error until the plugin is rebuilt from the matching `xdna-driver` branch or replaced by a repository package that loads.

## GPU and NPU together

Heavy GPU and NPU work at the same time can hang Strix Halo or corrupt NPU results while the GPU fabric clock changes speed ([amd/xdna-driver#1605](https://github.com/amd/xdna-driver/issues/1605)). The dashboard therefore holds that clock at its top speed while one of its FLM servers runs, chat or speech, and releases it after the last one has stopped. Holding it costs about 2.3 W at idle, measured in the sibling `strix-halo-inference` project.

It uses the root-owned script `/usr/local/sbin/halogen-fabric-clock` through one passwordless sudo rule; `strix-halo-inference`'s README (NPU models) has the one-time setup. FLM does not start when the clock cannot be held. If the script stops working, for example after a BIOS update, `FLM_FABRIC_CLOCK=off` in the dashboard's environment starts FLM without it; then do not use the GPU for other work meanwhile.

The other launchers on this machine hold and release the same clock without knowing of each other, so the dashboard checks it every two seconds. If Halogen or a PlasmaTop test releases it while FLM runs, the dashboard holds it again. If another program still uses the NPU when FLM stops, the dashboard waits for it before releasing. That covers programs of the same user, rootless containers included. A dashboard that was killed leaves the clock held until its next server stops, or until `sudo halogen-fabric-clock release`; `halogen-fabric-clock status` shows the state.

Only servers started by the dashboard are covered. For `flm` in a terminal, including the benchmark, hold the clock yourself or keep the GPU idle.

## Desktop app

`bun run desktop` opens the dashboard in a native GTK 4 / WebKitGTK window. Install the launcher once to start it from the application menu or the desktop instead of a terminal:

```bash
bun src/desktop.ts install
```

The launcher runs this checkout with the `bun` on your `PATH`, so run the install again after moving the repository. On Arch the window needs `webkitgtk-6.0`; the library comes prebuilt with the `webview-bun` package.

If no dashboard answers on its port, the app starts one as the transient user service `flm-dashboard` (`systemd-run --user`), passing on `PATH`, `DASHBOARD_PORT`, `PI_AGENT_DIRS`, `XDG_CACHE_HOME` and `FLM_*` variables. An already running dashboard, including one started with `bun run start`, is reused. Closing the window while FLM runs leaves it serving and shows a notification; open the app again to stop it. Closing the last window while FLM is stopped also stops the service, and with it the speech server of [live dictation](#live-dictation), unless another page is still dictating. A dashboard started from a terminal is never stopped by the app. The service's output goes to `journalctl --user -u flm-dashboard`. Without lingering (`loginctl show-user $USER -p Linger`), the user manager stops the service, and FLM with it, after you log out.

The window has no saved size or fullscreen shortcut, and a second launch opens a second window on the same dashboard. Checked on 2026-12-14 on KDE Plasma (Wayland): first launch started the service, closing with FLM stopped ended it, closing with FLM serving left it running, and reopening reattached to the same dashboard process.

## Qwen4 with the DFlash 2 drafter

`qwen4-dflash2:35b-a3b` is Qwen4-35B-A3B with a 405 MiB DFlash 2 draft that guesses 7 tokens per step on the CPU while the NPU checks them in one pass. `flm pull qwen4-dflash2:35b-a3b` fetches the draft and the `qwen4:35b-a3b` base package. The draft length is fixed in FLM; acceptance depends on the sampling settings, and FLM logs the acceptance length and hit rate after each reply.

The dashboard starts FLM with `FLM_DFLASH_GUARD=0`, unless that variable is already set in its environment. FLM's guard switches to plain decoding when it estimates that drafting does not pay off, but its fixed cost model undervalues drafting on this machine. Measured on 2026-12-14 with FLM 1.0.16 on Strix Halo (NPU power mode Default, system profile balanced), one run each, decode tokens per second:

| Prompt | Plain decoding | Drafter, guard on | Drafter, guard off |
|---|---|---|---|
| Math, thinking | 14.7 | 49.9 | 47.1 |
| Python code, thinking | 14.8 | 30.2 | 32.9 |
| JSON output, thinking | 14.8 | 33.2 | 34.4 |
| Open prose, thinking | 14.8 | 20.6 | 23.7 |
| Open prose, thinking off | | 14.5 | 15.3 |
| Image description, thinking off | | 16.4 | 20.1 |

Sampling keeps the model card defaults (temperature 1.0, top-p 0.95, top-k 20). Greedy decoding raised the draft hit rate by about one point and was not faster overall, and Qwen advises against greedy decoding in thinking mode; temperature 0.6 was slightly slower.

The package's 21.8 GB n-gram table, `Qwen4-35B-A3B-engram-Q8_0.gguf_file`, is unsloth's `Qwen4-35B-A3B-UD-Q8_K_XL-00002-of-00002.gguf` with three header bytes changed (`split.no`, `split.count`, `split.tensors.count`). On 2026-12-14 it was built from that local file with a btrfs reflink copy and a 4 MiB header patch from FLM's Hugging Face copy, then checked against FLM's SHA-256 (`0d6fdae2…`); `flm pull` reused it.

## Benchmarks across FLM versions

`bench/bench.ts` measures the installed FLM with fixed prompts, images and seeds, so two versions compare like for like. Stop FLM first; a full run takes about 10 minutes, one configuration at a time because they share the NPU.

```bash
bun bench/bench.ts run      # writes bench/results/<version>.jsonl
bun bench/bench.ts report   # medians of every saved version side by side
```

`BENCH_ONLY=<text>` runs only the configurations whose name contains the text and updates only their rows. Models that are not installed are skipped.

Measured on 2026-12-22 on Strix Halo (NPU power mode Default, system profile balanced, kernel 7.4.0-1, XRT 2.21.75, fabric clock not held):

| Test | 1.0.16 | 1.0.17 |
|---|---|---|
| Qwen4 prompt processing, 2k / 32k tokens | 909 / 829 tok/s | 1,212 / 1,014 tok/s |
| Qwen4 first token with an image: 720p / 1080p / 4K | 2.8 / 6.0 / 40 s | 1.5–2.0 / 3.2 / 17 s |
| Qwen4 decode, plain | 14.8 tok/s | 15.0 tok/s |
| Qwen4 decode, DFlash 2 drafter: math / code / JSON / prose | 47 / 40 / 34 / 17 tok/s | 45 / 37 / 34 / 18 tok/s |
| Qwen3.5 9B prompt processing, 2k / 32k tokens | 457 / 412 tok/s | 1,859 / 1,599 tok/s |
| Qwen3.5 9B first token with a 720p image | 3.9 s | 2.2 s |
| Qwen3.5 9B decode, plain | 9.8 tok/s | 10.7 tok/s |
| Qwen3.5 9B decode, DFlash 2 drafter: math / code / JSON / prose | | 38 / 34 / 36 / 15 tok/s |
| First reply after switching back to Qwen4, 9k-token system prompt | 16.8 s | 15.4 s, or 7.5 s with `--kv-spill-dir` |

- The dashboard runs FLM with `--img-pre-resize 0`, so images keep their full size, as in the 1080p and 4K figures. FLM's own default shrinks them to 720p.
- Drafter speed depends on the text, so small differences between versions mean little. The drafter rows use each model's default settings and at most 512 tokens per reply.
- `qwen3.5-dflash2:9b` is new in 1.0.17 and needs a 1.03 GiB draft next to `qwen3.5:9b`. `FLM_DFLASH_GUARD=0` made no difference for it. After a 12,600-token prompt the gain shrank to 10.6 tok/s from 9.2 tok/s.
- The dashboard does not pass `--kv-spill-dir`. It only helps when one server switches between models, and its files hold recoverable prompt text until the server stops.

1.0.17 also changes `POST /v1/completions`, which now sends the prompt to the model as is; use `/v1/chat/completions` for chat formatting. Pi and the dashboard do not use the old endpoint. See the [1.0.17 release notes](https://github.com/ROCm/FastFlowLM/releases/tag/v1.0.17).

## NPU power mode

On Linux, FLM's `--pmode` option is validated but ignored: FLM 1.0.12 applies it only on Windows, by running `xrt-smi`. The 1.0.13–1.0.16 release notes mention only a Windows fix for it and the 1.0.17 notes do not mention it; Linux behavior was not re-checked on either. The dashboard therefore does not pass it. Set the NPU power mode yourself with XRT, which needs root:

```bash
sudo xrt-smi configure --pmode turbo    # default, powersaver, balanced, performance or turbo
xrt-smi examine -r platform             # shows the current Power Mode
```

The setting applies to the whole NPU, not to one FLM process. Whether it survives a reboot or driver reload has not been checked; confirm it with `xrt-smi examine`. Measured on 2026-11-08 with `qwen3.5:9b`, an 18-token prompt, and 256 generated tokens, Turbo decoded at 9.64 tok/s versus 9.62 tok/s in Default mode, so it made no practical difference there.

## Model catalog and downloads

Open **Models** in the navigation, or visit **http://127.0.0.1:9097/models**. The table includes every model exposed by `flm list --json` for the installed build and hardware, not preview models for other NPU generations. Search by tag, parameter size, quantization, or capability, and filter by installed status or advertised capability. Details show model type, backend, minimum FLM version, thinking-toggle metadata, source links, and the exact `flm pull` command.

Download estimates sum only the required files in FLM's packaged `model_info.json`, read from `FLM_MODELINFO_PATH`, the directory of the `flm` program, or `/usr/share/flm`. Missing file-size entries produce **Unknown**, not a misleading partial total. Two-package tags, such as the DFlash, MTP, and DSpark speculative models (`qwen4-dflash2`, `gemma4-mtp`, `lfm3-dspark`, …), package only a small draft and reuse a base model; their estimate includes the base model while it is not installed, and details name the base. These are full-model estimates from a package snapshot, not current upstream quotes, remaining transfer bytes, parameter counts, or RAM requirements. Capabilities come from catalog flags and labels and are not a promise that every API/client workflow has been tested.

### Context information

The table always shows FLM's **default context**, which is not necessarily its maximum. Click **Details** for one model or **Inspect contexts** for the currently filtered list to inspect context ceilings. Inspections run at most three at a time in that page and are cached by the dashboard process. They fetch small `config.json` files from the model's catalog-listed Hugging Face repository; no weights are downloaded. Network failures remain visible and can be retried with Details.

For ordinary models, the ceiling is the language configuration's `max_position_embeddings` or equivalent, preferring `text_config` and never a vision encoder's context. It is labeled **config**, not a verified FLM runtime maximum or RAM guarantee. Unknown ceilings stay unknown. Single-turn Flash models with FLM's documented 1,024-token default have that as a fixed runtime cap, even when their shared base configuration advertises more. See the [official model cards](https://fastflowlm.com/docs/models/) before choosing large contexts. Requests, images, history, reasoning, and output share the context allowance.

### Download, cancel, and resume

Click **Download** on a missing model and confirm its tag, estimated size, and destination. The dashboard launches `flm pull <tag>` with an argument array, not a shell. Only tags from the current FLM catalog are accepted. One managed pull runs at a time, separately from inference; the catalog refreshes when it finishes. Inspect the combined stdout/stderr log for current-file progress, final verification, or errors. FLM's percentage is for the current file transfer, not overall model completion; its progress output labels MiB as MB.

**Cancel download** terminates only the owned pull process. FLM writes partial transfers to `.part` files and verifies size/hash before promoting completed files. Since 1.0.15, a pull fails only when a file stalls (under 1 KB/s for 2 minutes) instead of after one hour per file, and resumes from the partial file. Completed files and partial downloads are retained. Click Download again to resume with an ordinary pull; the dashboard never adds `--force` or deletes files. Resume depends on upstream range support. Avoid starting another pull of the same model outside the dashboard while one is active. The dashboard does not coordinate with other FLM processes downloading through the inference API or a terminal.

Closing the browser tab does not cancel a pull. Exiting the Bun dashboard cancels its managed pull and stops its managed inference server, with bounded SIGKILL escalation. Logs and job status are in-memory and reset when the dashboard restarts; model files remain on disk. There are deliberately no model-delete controls or automatic downloads on opening the catalog.

Verified on 2026-10-17: the native catalog exposed 44 models with complete packaged file totals. Context inspection returned config ceilings or documented fixed limits for 43, and Unknown for Whisper, whose speech decoder does not expose the same language-context fields. Browser checks covered filters, context inspection, mobile layout, and downloading the previously missing `qwen3:0.6b` model. FLM completed and verified all four files, the page changed its status to Installed, and it appeared in the server preload selector. That approximately 695 MB download was retained. Cancellation, failure, concurrent-pull rejection, and shutdown cleanup were tested with controlled child processes; a real interrupted network download/resume was not exercised.

## Live dictation

Open **Dictation** in the navigation, or visit **http://127.0.0.1:9097/dictation**, to speak into a microphone and watch the text appear. Choose a downloaded speech model and a microphone (**System default** follows PipeWire's default source), then press **Start**. **Language** tells Whisper what you speak instead of letting it guess; Parakeet always detects the language itself, so the choice is off for it. Text that can still change is shown grey and in italics; it becomes final after each pause. The [sphere](#the-sphere) shows whether the microphone is on and takes the shape of your voice while you speak; under it stand the loudness in dB and whether it counts as speech, so silence (a low level) is easy to tell from a microphone that delivers nothing (**No audio**). The latency readout shows the last and average time of each provisional and final request, and how long after you stop speaking the final text appears, so models can be compared. **Copy** and **Clear** act on the final text. **Stop** turns the microphone off at once and then finishes the words already spoken; during a model load it cancels the start, and the model stays loaded for the next one.

The microphone is on only between Start and Stop, shown by a red banner, the header status and the red circle around the sphere; the recording stream is called `FLM dictation` in PipeWire. Closing the page or losing the connection turns it off, and so does stopping the dashboard or a crash of the speech server. One page dictates at a time. Audio stays in memory: it goes from `pw-record` through a pipe to the dashboard and from there to FLM, which kept it in memory too (no file was opened during a transcription under `strace`, 2026-12-22). Neither audio nor transcripts are stored or logged; FLM's speech server is started without `FLM_LOG_CONTENT` and `FLM_LOG_RAW_OUTPUT` even when the dashboard has them.

### The sphere

The sphere is a standing wave, like the figures sand draws on a vibrating plate. Each of six frequency bands excites its own vibration mode, so a low vowel makes broad lobes, an "s" makes fine ripples, and quiet speech only bends the lines. Speech probability scales the movement, so noise that is not speech merely ruffles the surface.

| State | Circle | Sphere |
|---|---|---|
| Microphone off | Faint | Dark, turning slowly |
| Loading the speech model | Teal arc running around | A scan line draws the figure again and again |
| Listening | Solid red | Lit teal, red light from below |
| Speech | Solid red | Changes shape with the voice, bright lines |
| Restarting the speech model | Solid red | Torn into slices that jump |
| Finishing the text | Teal arc running around | Keeps a gentle shape without the red light |
| Stopped by an error | Faint | Broken into still slices with dim red lines |

The state is always written below the sphere too, and the whole element is a `meter` with the level as text for screen readers. With **reduced motion** set in the system, the sphere keeps its shape and position and only its brightness follows the voice. It is one WebGL2 fragment shader ([src/client/orb.ts](src/client/orb.ts)) without a graphics library. Without WebGL, or while a graphics driver recovers from a reset, a plain disc replaces it and everything else keeps working.

### How it works

The dashboard records the microphone itself with `pw-record` (16 kHz mono PCM on stdout), so the browser and the desktop window behave the same: WebKitGTK disables `getUserMedia` unless the host enables `enable-media-stream` and answers permission requests, and the prebuilt libwebview does neither. The page holds a WebSocket to `/api/dictation`; it carries the level, the text and the Stop command, and closing it stops the recording. The level is one message of about 90 bytes for each 32 ms of audio (31 a second): loudness, speech probability and the loudness of the six bands. No audio is sent to the page. The handshake must come from the dashboard's own origin, like every control request, so another website cannot start the microphone or read transcripts, and the page stays empty inside another site's frame. A chosen microphone is recorded with `node.dont-fallback` and `node.dont-reconnect`, so if it disappears the recording stops with an error instead of switching to another microphone.

`pw-record` runs under `stdbuf -o0`: on its own it holds audio back until it has 128 ms of it, whatever latency it is asked for, so the sphere would move only 8 times a second. Unbuffered, audio arrives every 21 ms.

[Silero VAD](https://github.com/snakers4/silero-vad) decides what is speech, from the sound itself rather than its loudness, so most hiss, hum, clicks and breaths are ignored and quiet speech is still heard; the measurements below show how often it errs. It gives a probability for each 32 ms of audio. Speech starts at 0.5 and lasts until the probability falls below 0.35, the thresholds Silero recommends, and an utterance with less than 160 ms of speech is dropped, unless it is the rest of a longer one that was cut. A failure of the detector stops the recording with an error. The network is small enough to run in plain TypeScript ([src/server/silero.ts](src/server/silero.ts)): `onnxruntime-node` would unpack to about 308 MB and `onnxruntime-web` to about 151 MB for a 1.2 MB model. The weights are `silero_vad_16k.safetensors` from [release v6.3](https://github.com/snakers4/silero-vad/tree/v6.3/src/silero_vad/data) (commit `63d4a2a7`), unchanged, SHA-256 `64cf7fecff23d5f1c4053940a94290b21959efae78b32b6e535f69758591797d`, under the MIT license kept next to them in [assets/silero-vad](assets/silero-vad). Nothing is downloaded at run time.

The dashboard splits the audio into utterances at pauses of 600 ms. While you speak it sends the whole utterance so far to FLM again whenever 300 ms of new audio has arrived, with at most one request in flight, and shows the result as provisional text. At a pause it transcribes the finished utterance once more as final text. An utterance without a pause is cut after 20 seconds at its quietest moment in the last 3 seconds. FLM itself has no live microphone endpoint: the `realtime-transcription` label in the catalog belongs to Lemonade, whose `/realtime` WebSocket does the same kind of VAD and interim re-transcription on top of a file endpoint.

Speech models run in a second FLM server, `flm serve -a <model> --port 52640`, owned by the dashboard, so trying one never reloads the chat model on port 52625 and never changes Pi's configuration. Both servers share the NPU. The speech server starts with the first dictation, switches model when you choose another one, and stays loaded for the next Start until **Stop speech server** or the dashboard exits. Its log is shown on the page. Closing the desktop window stops an idle dashboard and its speech server, unless another page is still dictating.

`flm list --json` reports `parakeet-tdt-v3:0.6b` as not installed on FLM 1.0.17 because its published `config.json` has no `flm_version` ("version 0.0.0 < 1.0.17"), yet FLM loads and runs it. The dashboard therefore also counts a speech model as installed when its folder holds every packaged file listed in `model_info.json` at its packaged size; partial downloads keep a `.part` suffix and do not count. FLM re-checks the Parakeet v3 files on every start because of the same warning, which is part of its 7-second load.

### Measured results

The first table and the notes below it were measured on 2026-12-22 with loudness-based speech detection, before Silero VAD replaced it; the [comparison](#silero-vad-against-loudness) after them shows what that changed. FLM 1.0.17 ran on Strix Halo (NPU power mode Default, chat server stopped) through a test dashboard, real `pw-record` and the real FLM speech server. The microphone was a PipeWire playback stream of known recordings (no audio device was created and no real microphone was used): nine LibriSpeech test-clean utterances in English (58 s) and twelve clips from the `eduardem/romanian-speech-v2` dataset in Romanian (81 s), joined with 1.2-second pauses, with pink noise at about -70 dBFS mixed in as a microphone noise floor. Word error rates count punctuation-free words, Romanian diacritics included.

| | parakeet-tdt-v3:0.6b | whisper-v3:turbo |
|---|---|---|
| Model load (cold) | 7 s | 0.7 s |
| Provisional request, median | 49 ms (English), 53 ms (Romanian) | 0.9 s (English), 1.1 s (Romanian) |
| Provisional text refreshed every | 0.39 s | 1.0–1.3 s |
| Final request, median | 54–59 ms | 0.9–1.3 s |
| Final text after the speaker stops, median | 0.66 s (0.6 s of it is pause detection) | 2.3–2.5 s |
| English error rate, live / whole file at once | 1.6% / 2.4% | 0.8% / 1.6% |
| Romanian error rate, live / whole file at once | 9.1% / 6.7% | 2.4% / 4.2% |
| 51 s of English without pauses, live error rate | 0.0%, final text every 20 s | 0.0%, final text every 20 s |

- Parakeet is fast enough that the provisional text keeps up with speech; Whisper is more accurate, especially in Romanian, but its provisional text lags by a second or two. Whisper detected Romanian by itself for every utterance; several English utterances came back lowercase without punctuation.
- Parakeet's live Romanian errors are mostly a dropped `ș` (`și` heard as `i`, `niște` as `nite`) in short utterances, which it got right with the whole recording as context. It is very sensitive to exact digital silence: with the same clips padded by zero samples instead of noise, the live Romanian error rate rose to 12.1%, and even 10 ms of zero padding changed `înmulțiți-vă și umpleți` into `înmulții-vă i umplei`. Real microphones have a noise floor, but a noise gate or noise suppression that outputs exact silence may cause it.
- A language hint helps Whisper with short audio, which matters most for provisional text. In a separate check on 2026-12-22, it took the first 1.5 seconds of 2 of 10 Romanian clips for Swedish or Bulgarian on its own, and none with `language=ro`. Whole sentences had the same errors and speed either way (10 Romanian and 8 English clips). A wrong hint is worse than none: an English clip sent as Romanian came back as unrelated Romanian text. Parakeet returned the same text with or without a hint.
- Whisper can get stuck on repeated words: FLM decodes a window again, up to six times, when its text looks repetitive or unlikely, and a runaway loop costs about 10 seconds per try. With `language=ro`, 4 of 6 clips of one word repeated for 4–9 seconds took 12–31 seconds; the same clips without a hint took at most 2.1 seconds. FLM keeps working after the client disconnects and ignored `temperature=0` and `max_tokens`. The dashboard therefore restarts the speech server when a request takes over 4 seconds (Whisper stops in 0.2 s and loads in 0.6 s), says so on the page, and keeps recording. Provisional text then resumes with the next utterance, and a stuck final is retried without the language hint and without a limit, so no speech is lost. Parakeet has not shown this.
- One Parakeet provisional result during the English run was a runaway repetition (`a little bit of a little bit of …`); the final text for that utterance was correct.
- Long speech without pauses is cut into 20-second utterances. Each provisional request then sends up to 20 seconds of audio: up to 110 ms with Parakeet and 2.2 s with Whisper. A cut can fall inside a word when no quieter moment exists.

The user tried the page with their own microphone on 2026-12-22, before Silero VAD and the sphere were added, and it worked; all figures here come only from test recordings.

#### Silero VAD against loudness

Measured on 2026-12-22 on the same machine (system profile balanced), old and new version on the same recordings. Utterances are what the dashboard sends to the speech model; for noise each one is a mistake.

| Recordings | Loudness | Silero VAD |
|---|---|---|
| 120 clips of everyday sounds, 10 minutes (ESC-50: typing, breaths, clicks, knocks, rain, vacuum cleaner, …) | 134 utterances | 16, from coughs, sneezes, laughter, a dog, a baby, sipping and a clock |
| 100 one-second background noises (Speech Commands) | 82 utterances | 0 |
| 90 seconds of instrumental music | 9 utterances | 3, all from one piece |
| Live, 51 s of noise only, Whisper | 10 invented texts such as `Thank you.` and `Продолжение следует...`, model stuck twice | nothing sent |
| 24 sentences at -56 dB, very quiet | 18 missed | 0 missed |
| 400 single words ("yes", "no") at normal loudness / at -42 dB | 6 / 20 lost | 7 / 7 lost |
| Live English word errors, both models (132 words) | 1 | 1 |
| Live Romanian word errors (118 words): Parakeet / Whisper | 17 / 8 | 20 / 7 |
| The same with digital silence between words: Parakeet / Whisper | 16 / 13 | 18 / 16 |
| Parakeet on 100 other Romanian sentences (1,698 words), with a noise floor / with digital silence | 12.4% / 22.4% | 12.2% / 21.2% |
| Final text after the speaker stops, median: Parakeet / Whisper | 0.65–0.68 s / 2.1–2.6 s | 0.66–0.68 s / 2.2–2.7 s |

- The live Romanian differences are small, from one error fewer to three more, and larger samples do not confirm them: Parakeet showed none on 100 further sentences, and Whisper made 12 errors instead of 11 on 16 of those (256 words).
- Digital silence between words costs accuracy with either detector and either model; it nearly doubles Parakeet's Romanian errors. Mixing faint noise into the audio before transcription lowered them from 21.2% to 18.0%, but made almost as many sentences worse as better, so the dashboard does not do it.
- Coughs, laughter and similar voice-like sounds can still pass as speech for a moment, and singing probably does.
- The TypeScript network matches the official ONNX model with ONNX Runtime 1.32.0: over 30,780 frames of speech, noise and music the largest difference in probability was 0.000009, and no frame changed sides at either threshold. A test keeps checking this on a short recording. One 32 ms frame takes 0.35 ms (99th percentile 0.5 ms), about 1% of a CPU core.
- The sphere takes about 0.2 ms of GPU time a frame at 1280×880. The whole browser used 0.3% of the GPU and 5% of a CPU core with the microphone off (20 frames a second), and 1.4% and 10% during speech (60 frames a second); a double-density screen raises the GPU share to 2.2%. The same page without the sphere used 0.7% and 14% during speech, because of the fallback disc and the blinking dot. A hidden or minimized page draws nothing.
- The page was checked in headless Chromium at 1280 and 390 pixels wide, and in WebKitGTK 6.0 through the desktop app's own libwebview on a private virtual display, where it ran at 60 frames a second with about 1% of the GPU.

### Other speech models

FLM 1.0.17 serves every standalone speech model the same way (`flm serve -a <model>` and `POST /v1/audio/transcriptions`), so each one appears on the page once downloaded from **Models**. Sizes are packaged download totals.

| Model | Languages | Download | For live dictation |
|---|---|---|---|
| `parakeet-tdt-v3:0.6b` | 25 European languages, including English and Romanian | 1.26 GB | Downloaded. Fastest measured; weaker than Whisper on Romanian. |
| `parakeet-tdt-v2:0.6b` | English only | 1.24 GB | Same architecture as v3, so presumably as fast; worth trying for English only. |
| `whisper-v3:turbo` | Whisper's 99 languages | 0.65 GB | Downloaded. Most accurate measured, about 1 s per request. |
| `whisper:medium` | Whisper's 99 languages | 0.59 GB | FLM reports a decoder 3 times slower per token than turbo and a higher error rate; not suited to live use. |
| `cohere-transcribe2:nano` | 14 languages, including English but not Romanian | 0.92 GB | FastConformer encoder like Parakeet, all on the NPU on Linux; likely fast, untested. |
| `r2t2:1.7b` | 30 languages, best at Chinese and English | 3.92 GB | Built for streaming, but FLM streams only files; 1.7B decoder and 3.2–4.5 GB of memory make repeated re-transcription costly. Untested. |

## Pi follows the running server

Starting the server from the dashboard registers in Pi only what that server answers, so Pi's model list holds no FLM entries while FLM is off. With a preload, Pi gets just that model as `flm/<tag>` and it becomes the default for new sessions. Without a preload, FLM loads whatever model a request names, so every downloaded conversational model is registered and Pi's default is left alone. Standalone speech, decision, embedding, reranking, and next-edit models are never registered.

The dashboard updates `models.json` and `settings.json` in `~/.pi/agent` and `~/.pi-bolt-trial/agent`, the same directories the sibling `strix-halo-inference` launcher manages. Set `PI_AGENT_DIRS` to a colon-separated list for other directories; missing ones are skipped. Pi reads `defaultProvider` and `defaultModel` from `settings.json`, but the pi-stuff accounts extension restores its last-used model from `pi-accounts-selection.json` when the TUI starts, so that file is switched too where it exists, under the extension's lock. Before changing anything, the dashboard saves each directory's previous default in `~/.cache/flm-dashboard/pi-profile.json`.

When FLM exits, through **Stop**, Ctrl+C, or a crash, the dashboard removes `providers.flm` and restores the saved default, unless you picked another model in Pi while FLM ran; that choice is kept. A saved default whose provider disappeared meanwhile, such as another local engine that stopped, is not restored, and Pi falls back to its own default. Other providers and settings are left alone. If the dashboard itself is killed, the next dashboard start clears the leftover profile.

Open Pi sessions keep their model; new sessions use the new default, and `/model` reloads the list. Pi writes `settings.json` itself when you change model or thinking level, so avoid doing that at the moment the server starts or stops. Only plain JSON is supported: a file with comments makes the update fail with a message in the server log, and FLM keeps running.

Entries use catalog vision and reasoning metadata. Qwen4 gets its reasoning-effort levels (see the manual example below); other models get thinking toggles only when they advertise toggle support. Context lengths conservatively use the smaller of each model's default and the server's context override; Flash defaults already match their fixed 1,024-token limit. Each response gets up to one quarter of that allowance, capped at 32,768 tokens. Larger runtime contexts require manual configuration.

### Manual configuration example

Start the native FLM server:

```bash
FLM_DFLASH_GUARD=0 flm serve qwen4-dflash2:35b-a3b --host 127.0.0.1 --port 52625 --img-pre-resize 0 --cors 0
```

Merge `providers.flm` from [examples/pi-models.example.json](examples/pi-models.example.json) into `~/.pi/agent/models.json`, preserving existing providers. Open `/model` in Pi to reload the file and select FLM. The API key is a placeholder; the server does not require authentication.

The example enables text and image input with a 131,072-token context and a chosen 32,768-token per-response output allowance. Prompt, images, tool history, reasoning, and output share the total context. FLM loads the vision weights automatically; `--img-pre-resize 0` disables its image resizing, while Pi's own attachment limits still apply.

Pi's `/thinking` levels map to Qwen4's reasoning efforts `off`, `low`, `high` (FLM's default) and `xhigh`; Pi clamps `minimal` to `low`, `medium` to `high` and `max` to `xhigh`. The effort goes in `chat_template_kwargs.reasoning_effort`, not the top-level `reasoning_effort`: on FLM 1.0.16 the top-level field folds `xhigh` into `high` and overrides the template kwarg (checked 2026-12-14 with a fixed seed). `/thinking off` also applies Qwen's non-thinking sampling (temperature 0.7, top-p 0.8, presence penalty 1.5). Other models with a thinking toggle get `think: false` for `off` and `think: true` otherwise. Pi's Chat Completions integration handles streaming and tool calls without an additional model-config switch. On 2026-12-14 Pi used this entry through the dashboard for a tool call and for each thinking level; Pi image input was not tested.

## Development

### Project layout

```text
src/
  index.ts           # Entry point and shutdown handling
  desktop.ts         # Native window, dashboard service and launcher install
  server/            # HTTP routes, FLM lifecycle, catalog, downloads, and dictation
  client/            # React pages, HTML entry points, and Tailwind styles
    components/      # Shared navigation, logs, and model details
tests/
  fixtures/          # Controlled child processes for lifecycle tests, and a sentence of public-domain speech
bench/               # Version-to-version FLM benchmark and its results
examples/            # Pi provider configuration
packaging/           # Recipe for the system's NPU driver plugin
research/            # Notes on setups tested but not in use (Sweep Next-Edit in VS Code)
assets/              # Launcher icon and Silero VAD weights
```

Bun bundles the HTML entry points in `src/client/` when the server imports them. Each page mounts its own React root; navigation uses ordinary links, without a client router. `bunfig.toml` enables `bun-plugin-tailwind`, and `src/client/dashboard.css` defines the theme and common control styles. No separate build step is required.

Browser code uses type-only imports from the server modules for API shapes; server implementation code is not bundled into the browser. Page requests are aborted on unmount. Polling waits for each response before scheduling another, pauses while the page is hidden, and ignores responses superseded by a control action.

To install dependencies:

```bash
bun install
```

To run:

```bash
bun run start
```

To test lifecycle ownership, stop escalation, input validation, browser-origin protections, utterance segmentation, microphone cleanup, and the fabric clock's handling:

```bash
bun test
```

The tests use a controlled child process and a simulated fabric clock to verify dashboard behavior, not to claim FLM API compatibility. On 2026-12-24 a separate run with the portable FLM 1.0.17 covered chat, an image, dictation of a recorded clip, a speech restart and stopping, with the real clock held throughout and taken back within about two seconds after another program released it. On 2026-10-17, a separate browser check started native FLM 1.0.9 with a Qwen3.5 9B preload at 4K context, observed logs and Ready status, received `42` from a real completion, and stopped the server through the UI. Starting without a preload and loading the model on the first real completion were also verified, as was Ctrl+C cleanup of a running child. On 2026-10-24, FLM 1.0.10 with a Qwen3.6 35B preload at 256K context reached Ready after about 9 seconds without I/O-thread errors and answered a real completion. This does not validate Pi vision or tool calling, or full-context inference.

To type check:

```bash
bun check
```

The React migration was checked in Chromium at desktop and 390px mobile widths with a controlled FLM child and mocked download and Pi-sync responses. Checks covered start/stop, search and status filters, context inspection, details focus and Escape handling, log follow, download cancellation, and Pi confirmation. The manual Pi sync was replaced on 2026-12-14 by registering the running server's model when it starts. These checks did not run native inference, download model weights, or write the user's Pi config.
