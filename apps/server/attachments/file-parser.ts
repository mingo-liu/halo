import { parentPort, workerData } from 'node:worker_threads';
import { z } from 'zod';

const input = z.object({ extension: z.enum(['pdf', 'docx']), data: z.instanceof(Uint8Array) }).parse(workerData);
try {
  let text: string;
  let pdfScanPages: number[] = [];
  if (input.extension === 'pdf') {
    const { PDFParse } = await import('pdf-parse');
    const parser = new PDFParse({ data: input.data, isEvalSupported: false, useSystemFonts: false });
    try {
      const info = await parser.getInfo();
      if (info.total > 500) throw new Error('PDF 最多支持 500 页。');
      const pages = (await parser.getText()).pages;
      text = pages.map((page) => page.text).join('\n\n');
      pdfScanPages = pages.flatMap((page, index) => page.text.trim() ? [] : [index + 1]);
    } finally { await parser.destroy(); }
  } else {
    const mammoth = await import('mammoth');
    text = (await mammoth.extractRawText({ buffer: Buffer.from(input.data) })).value;
  }
  if (text.length > 1_000_000) throw new Error('文档内容过长，请拆分后上传。');
  if (!text.trim() && input.extension !== 'pdf') throw new Error('没有识别到文字，请检查文档内容。');
  parentPort?.postMessage({ text, pdfScanPages });
} catch (error) {
  const detail = error instanceof Error && /最多支持|请拆分|没有识别到/.test(error.message) ? error.message : '无法读取文档，请检查文件是否损坏、加密或格式不符。';
  parentPort?.postMessage({ error: detail });
}
