import Papa from 'papaparse';
import { worksheetRows } from './v5-worksheet.js';

export function readCsv(bytes, options) {
  let source;
  try {
    source = new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  } catch {
    throw new Error('請用 Excel 將檔案另存為 CSV UTF-8，再匯入。');
  }
  if (source.includes('\0')) throw new Error('CSV 檔案格式無效。');
  const {data, errors} = Papa.parse(source, {delimiter:',', skipEmptyLines:true, preview:502});
  if (errors.length) throw new Error('CSV 格式無效，請檢查逗號與引號。');
  if (data.length > 501 || data.some(row => row.length > 100)) {
    throw new Error('每次可匯入最多 500 筆題目。');
  }
  const worksheet = new Map(data.map((row,index) => [index+1, new Map(row.entries())]));
  return worksheetRows(worksheet, options);
}
