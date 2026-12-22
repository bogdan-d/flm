# Sweep Next-Edit in VS Code

Status on 2026-12-22: tested, not set up. `sweep-next-edit:1.5b` is downloaded. Checked with FLM 1.0.17 and VS Code 1.151.1.

**When to revisit:** FLM's docs say 1.0.18 adds speculative decoding for this model, about 3x faster on typical next-edit prompts. Re-measure then.

## Choice

Use the [AI Autocomplete](https://github.com/Raboo/vscode-ai-autocomplete) extension (`raboo.ai-autocomplete`, 1.6.2) with a second FLM server that runs only Sweep. FLM keeps one chat model loaded per server, so sharing the dashboard's server would unload Qwen4.

| Extension | Why or why not |
|---|---|
| AI Autocomplete | Custom server address, actively maintained, and builds the prompt layout the 1.5B model was trained on |
| NESweep (`SR-team.nesweep`) | Custom server address, but its prompt has the cursor markers and line ranges of Sweep's 7B v2 model |
| Sweep's own (`SweepAI.sweep-nes`) | Has a port setting only, no server address or model name |

AI Autocomplete is a small project (about 1,300 Open VSX downloads) and says it has no telemetry. Only its Sweep prompt and request code was read, not the whole extension.

## Measurements

The extension's own prompt code was run against FLM with the request fields it sends, outside VS Code. After a parameter rename in a function signature, the model correctly renamed the remaining uses. The extension itself was not installed. Times are for the whole suggestion:

| Situation | Time |
|---|---|
| Sweep alone, or Qwen4 loaded but idle on another server | 1.6–1.8 s |
| While Qwen4 generates | 2.6–8.3 s |

Qwen4 with its drafter slowed from about 37 to 29 tok/s while sharing the NPU. Ordinary as-you-type completions took 2.2 s, too slow to be useful, so the setup below uses next-edit only.

## Setup

1. Start Sweep on its own port:

   ```bash
   FLM_MODEL_PATH=/home/bogdan/models/flm flm serve sweep-next-edit:1.5b --port 52626 --cors 0
   ```

   For regular use, run it as a systemd user service instead of in a terminal.

2. Download the `.vsix` from the [latest release](https://github.com/Raboo/vscode-ai-autocomplete/releases/latest), which its author recommends for stock VS Code, and install it:

   ```bash
   code --install-extension ai-autocomplete-1.6.2.vsix
   ```

3. Add to the VS Code user settings. Name the model explicitly, because FLM's `/v1/models` lists the whole catalog. `hostFlavor` marks the server as self-hosted; FLM is not vLLM, but has no flavor of its own.

   ```jsonc
   "aiAutocomplete.backends": [
     { "id": "flm-sweep", "kind": "openai", "hostFlavor": "vllm", "baseUrl": "http://127.0.0.1:52626/v1", "nextEditModel": "sweep-next-edit:1.5b", "use": ["nextEdit"] }
   ],
   "aiAutocomplete.nextEdit.backend": "flm-sweep",
   "aiAutocomplete.completions.enabled": false,
   "aiAutocomplete.privacy.localOnly": true,
   ```

4. Turn off Copilot's inline suggestions, which compete for the same suggestions and the `Tab` key: set `github.copilot.nextEditSuggestions.enabled` to `false`, and `"*"` in `github.copilot.enable` to `false`. Kilo Code's autocomplete also competes; it was already off.

To check the result, run **AI Autocomplete: Manage Backends** and use **Test connection**. **AI Autocomplete: Why No Suggestion?** explains missing suggestions.
