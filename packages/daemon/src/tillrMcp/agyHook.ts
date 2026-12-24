import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface RunAgyHookOptions {
  env?: Record<string, string | undefined>;
  stdin?: AsyncIterable<Buffer | string> | string;
  stdout?: { write: (chunk: string) => unknown };
  fetchFn?: typeof fetch;
}

async function readAllStdin(stdin: AsyncIterable<Buffer | string>): Promise<string> {
  const chunks: string[] = [];
  for await (const chunk of stdin) {
    chunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
  }
  return chunks.join('');
}

export async function runAgyHook(opts: RunAgyHookOptions = {}): Promise<void> {
  const env = opts.env ?? process.env;
  const stdout = opts.stdout ?? process.stdout;
  const fetchFn = opts.fetchFn ?? fetch;

  const url = env.TILLR_HOOK_URL?.trim();
  const token = env.TILLR_HOOK_TOKEN?.trim();
  if (!url || !token) {
    stdout.write('{}');
    return;
  }

  try {
    const body = typeof opts.stdin === 'string' ? opts.stdin : await readAllStdin(opts.stdin ?? process.stdin);
    const res = await fetchFn(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body,
    });
    if (!res.ok) {
      stdout.write('{}');
      return;
    }
    const text = await res.text();
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      stdout.write('{}');
      return;
    }
    stdout.write(text);
  } catch {
    stdout.write('{}');
  }
}

const invokedDirectly =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  void runAgyHook();
}
