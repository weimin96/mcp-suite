import { loadModraWasm } from "./modra-wasm.mjs";

let kernel;
self.addEventListener("message", async ({ data }) => {
  const { id, type, module, request } = data ?? {};
  try {
    if (type === "init") {
      // The caller supplies a compiled WebAssembly.Module via structured clone.
      if (!(module instanceof WebAssembly.Module)) throw new Error("Expected a compiled WASM module");
      kernel = loadModraWasm(module);
      await kernel;
      self.postMessage({ id, ready: true });
    } else if (type === "evaluate") {
      if (!kernel) throw new Error("WASM worker is not initialized");
      const response = (await kernel).evaluate(request);
      self.postMessage({ id, response });
    } else {
      throw new Error("Unknown WASM worker message type");
    }
  } catch (error) {
    self.postMessage({ id, error: { code: "worker_error", message: String(error) } });
  }
});
