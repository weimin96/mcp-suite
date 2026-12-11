const MAX_INPUT_BYTES = 256 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export async function loadModraWasm(source) {
  if (typeof source === "string" || source instanceof URL) {
    const response = await fetch(source);
    if (!response.ok) throw new Error(`WASM fetch failed (HTTP ${response.status})`);
    source = await response.arrayBuffer();
  }
  const module = source instanceof WebAssembly.Module ? source : await WebAssembly.compile(source);
  const { exports: wasm } = await WebAssembly.instantiate(module, {});

  function evaluateJson(bytes) {
    if (!(bytes instanceof Uint8Array)) throw new TypeError("Expected UTF-8 bytes");
    if (bytes.length > MAX_INPUT_BYTES) {
      return { version: 1, error: { code: "input_limit", message: "request exceeds 256 KiB" } };
    }
    const input = wasm.modra_alloc(bytes.length) >>> 0;
    if (!input) throw new Error("WASM input allocation failed");
    let output = 0;
    let outputLength = 0;
    try {
      new Uint8Array(wasm.memory.buffer, input, bytes.length).set(bytes);
      output = wasm.modra_evaluate(input, bytes.length) >>> 0;
      if (!output) throw new Error("WASM rejected the input buffer");
      outputLength = wasm.modra_output_len() >>> 0;
      // Evaluation may grow memory, invalidating the view used for the input.
      const response = new Uint8Array(wasm.memory.buffer, output, outputLength);
      return JSON.parse(decoder.decode(response));
    } finally {
      if (output) wasm.modra_free(output, outputLength);
      wasm.modra_free(input, bytes.length);
    }
  }

  return {
    evaluateJson,
    evaluate(request) {
      return evaluateJson(encoder.encode(JSON.stringify(request)));
    },
  };
}
