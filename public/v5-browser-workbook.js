import { BlobReader, ZipReader } from '@zip.js/zip.js';
import { readCsv } from './v5-csv.js';
import { parseWorksheet, worksheetRows } from './v5-worksheet.js';

async function workbookXml(file) {
  const zip = new ZipReader(new BlobReader(file), {useWebWorkers:false});
  const limit = 12 * 1024 * 1024;
  const names = new Set();
  const parts = new Map();
  let declared = 0;
  let expanded = 0;
  try {
    for await (const entry of zip.getEntriesGenerator()) {
      const {filename, uncompressedSize} = entry;
      declared += uncompressedSize;
      if (names.has(filename) || names.size >= 200 || declared > limit || entry.encrypted ||
          /externalLinks|vbaProject|embeddings|\.bin$/i.test(filename)) throw new Error('Unsupported workbook');
      names.add(filename);
      if (!/^(?:\[Content_Types\]\.xml|xl\/(?:_rels\/workbook\.xml\.rels|workbook\.xml|sharedStrings\.xml|worksheets\/[\w.-]+\.xml))$/i.test(filename)) continue;
      const chunks = [];
      let size = 0;
      await entry.getData(new WritableStream({write(chunk) {
        expanded += chunk.length;
        size += chunk.length;
        if (expanded > limit || size > uncompressedSize) throw new Error('Workbook expands beyond limit');
        chunks.push(chunk);
      }}), {checkSignature:true});
      if (size !== uncompressedSize) throw new Error('Invalid workbook size');
      parts.set(filename, new Uint8Array(await new Blob(chunks).arrayBuffer()));
    }
    if (!parts.has('[Content_Types].xml')) throw new Error('Not an Excel workbook');
    return parts;
  } finally {
    await zip.close();
  }
}

export async function readLocalFile(file) {
  if (!file || file.size === 0 || file.size > 2 * 1024 * 1024) {
    throw new Error('請選擇 2 MiB 以內的 Excel 或 CSV 檔案。');
  }
  const options = {requireAnswer:false};
  if (/\.csv$/i.test(file.name)) return readCsv(await file.arrayBuffer(),options);
  if (!/\.xlsx$/i.test(file.name)) throw new Error('支援 .xlsx 和 .csv 檔案。');
  let worksheet;
  try {
    worksheet = parseWorksheet(await workbookXml(file));
  } catch {
    throw new Error('無法讀取這份 Excel。請確認檔案是 .xlsx 且沒有加密。');
  }
  return worksheetRows(worksheet,options);
}
