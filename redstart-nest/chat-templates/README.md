# Chat template overrides

Drop-in Jinja chat templates to pass to llama-server via `--chat-template-file`
(wired through a profile's `chatTemplateFile` config field in `buildArgs`).

`--jinja` uses the template **embedded in the GGUF** by default. Some models ship
a template that renders tool calls with constructs Python's Jinja allows but
llama.cpp's C++ Jinja engine (minja) does not — when that happens, llama-server
errors on the tool-call render and falls back to emitting the model's call as
plain assistant `content` (a raw JSON blob) instead of a structured `tool_calls`
field. Overriding the template with a minja-compatible one fixes it.

## `qwen3.6-tools.jinja`

For the **Qwen3.6 / Qwen3.5 35B-A3B** family, whose official template breaks tool
calling under llama.cpp: it iterates tool-call arguments with the `| items`
*filter* and uses other Python-only constructs that minja rejects.

- **Source:** [froggeric/Qwen-Fixed-Chat-Templates](https://huggingface.co/froggeric/Qwen-Fixed-Chat-Templates)
  (`chat_template.jinja`), a faithful fix of the official Qwen 3.5/3.6 template
  tested on llama.cpp / LM Studio / MLX / vLLM. Fetched verbatim.
- **What it fixes:** replaces the `| items` filter with the `.items()` method
  (minja-supported), keeps the native `<tool_call><function=…><parameter=…>`
  format the model was trained on (so llama.cpp's parser recognizes it), and
  guards every optional template variable with an `is defined` default.

### Only for the models it was written for

Every template here must have an entry in `BUNDLED_TEMPLATES`
(`daemon/chat-template-choice.mjs`) listing the GGUF `general.architecture`
values it is for (`qwen3.6-tools.jinja`: `qwen35`, `qwen35moe`). At launch
Nest reads the model's header. If the architecture is not on the list, it
skips the override, uses the model's embedded template, and says so in the
run's log (`[redstart] chat template: ...`). This matters because the override
lives on the profile, and picking a different model keeps it: Qwen3-4B
(`qwen3`) under this template wrote a broken tool-call format (agent bench,
2026-11-11). A template file not listed there is treated as your own and
applied unchecked. `scripts/test-chat-template-choice.mjs` fails if a
`.jinja` here has no entry.

### Use it
Point a profile at it. Either set `chatTemplateFile` in the profile config,
or add to the profile's **Extra llama-server flags** (Model → Advanced settings), with quotes around
the path if it has spaces:

```
--chat-template-file <abs-path>/redstart-nest/chat-templates/qwen3.6-tools.jinja
```

Then stop and start the model (llama-server reads its arguments only at
launch). Confirm success: a tool request returns a populated
`tool_calls` field with empty `content`, not a ```json block in the message.

> If llama-server logs a template **render error** at startup, the model's args
> hit a construct minja still rejects; the `barubary` / `allanchan339` fixed
> templates are alternatives with different trade-offs.
