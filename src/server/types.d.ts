declare module "bplist-parser" {
  export function parseBuffer(buffer: Buffer): unknown[];
}

declare module "bplist-creator" {
  export default function bplistCreator(obj: unknown): Buffer;
}
