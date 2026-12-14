import { StringDecoder } from 'node:string_decoder';

export class NdjsonLineSplitter {
  private buffer = '';
  private decoder = new StringDecoder('utf8');

  push(chunk: string | Buffer): string[] {
    this.buffer += typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    const lines: string[] = [];
    let idx: number;
    while ((idx = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, idx).replace(/\r$/, '');
      this.buffer = this.buffer.slice(idx + 1);
      if (line.trim()) {
        lines.push(line);
      }
    }
    return lines;
  }

  flush(): string[] {
    this.buffer += this.decoder.end();
    const rest = this.buffer.trim();
    this.buffer = '';
    return rest ? [rest] : [];
  }
}
