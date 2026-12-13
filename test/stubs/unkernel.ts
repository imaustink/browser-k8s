// Stands in for unkernel in unit tests: the modules under test import it,
// but none of the tests boot a kernel.
export const bundledKernelUrl = new URL("https://example.test/unkernel.wasm");
export const createKernel = (): never => {
  throw new Error("unit tests don't boot kernels");
};
export const loadKernelModule = createKernel;
export type Pty = unknown;
