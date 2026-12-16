/**
 * Throwaway probe for #136: does this runner have outbound UDP? Sends one STUN binding request to
 * Cloudflare's public STUN server and waits for the answer. Prints only whether it came and how
 * fast, never the mapped address.
 */
import { createSocket } from "node:dgram";
import { randomBytes } from "node:crypto";

const transaction = randomBytes(12);
const request = Buffer.concat([
  Buffer.from([0x00, 0x01, 0x00, 0x00, 0x21, 0x12, 0xa4, 0x42]),
  transaction,
]);
const socket = createSocket("udp4");
const sentAt = performance.now();

const timer = setTimeout(() => {
  process.stdout.write("UDP: no STUN answer from stun.cloudflare.com:3478 within 5 s\n");
  socket.close();
  process.exit(1);
}, 5_000);

socket.on("message", (message) => {
  if (message.length < 20 || !message.subarray(8, 20).equals(transaction)) return;
  clearTimeout(timer);
  const ms = Math.round(performance.now() - sentAt);
  process.stdout.write(`UDP: STUN binding answered in ${ms} ms\n`);
  socket.close();
});

socket.send(request, 3478, "stun.cloudflare.com");
