import { open, unlink } from "node:fs/promises";

const [lockPath] = process.argv.slice(2);
if (lockPath === undefined) {
  process.exitCode = 2;
} else {
  const handle = await open(lockPath, "wx", 0o600);
  process.stdout.write("ready\n");
  await new Promise((resolve) => setTimeout(resolve, 350));
  await handle.close();
  await unlink(lockPath);
}
