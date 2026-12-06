import Papa from 'papaparse';
import { worksheetRows } from './v5-worksheet.js';

export function readCsv(bytes) {
  let source;
  try {
    source = new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  } catch {
    throw new Error('請用 Excel 將檔案另存為 CSV UTF-8，再匯入。');
  }
  if (source.includes('\0')) throw new Error('CSV 檔案格式無效。');
  const worksheet = new Map();
  let line = 1;
  let cursor = 0;
  Papa.parse(source, {delimiter:',',step({data,errors,meta}) {
    if (errors.length) throw new Error(`第 ${line} 列 CSV 格式無效，請檢查逗號與引號。`);
    if (data.length > 100) throw new Error(`第 ${line} 列欄位過多。`);
    if (data.some(value=>value.trim())) {
      worksheet.set(line,new Map(data.entries()));
      if (worksheet.size > 501) throw new Error('每次可匯入最多 500 筆題目。');
    }
    line += source.slice(cursor,meta.cursor).match(/\r\n|\n|\r/g)?.length ?? 0;
    cursor = meta.cursor;
  }});
  return worksheetRows(worksheet);
}
