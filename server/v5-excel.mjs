import yauzl from 'yauzl';
import { crc32 } from 'node:zlib';
import { fail } from './http.mjs';
import { quizFields as fields } from '../public/v5-fields.js';
import { parseWorksheet, worksheetRows } from '../public/v5-worksheet.js';

export const workbookLimit = 2 * 1024 * 1024;

function workbookParts(bytes) {
  return new Promise((resolve,reject) => {
    yauzl.fromBuffer(bytes,{lazyEntries:true},(error,zip) => {
      if(error){reject(error);return;}
      let inflated=0,actual=0;
      const names=new Set();
      const parts=new Map();
      zip.on('error',reject);
      zip.on('end',()=>{
        if(!names.has('xl/workbook.xml') || !names.has('[Content_Types].xml')) reject(Error('XLSX required'));
        else resolve(parts);
      });
      zip.on('entry',entry=>{
        inflated+=entry.uncompressedSize;
        if(names.has(entry.fileName)||names.size>=200||inflated>12*1024*1024||
          entry.generalPurposeBitFlag&1||/externalLinks|vbaProject|embeddings|\.bin$/i.test(entry.fileName)) {
          zip.close(); reject(Error('Unsupported Excel archive'));return;
        }
        names.add(entry.fileName);
        if(entry.fileName.endsWith('/')){zip.readEntry();return;}
        zip.openReadStream(entry,(streamError,stream)=>{
          if(streamError){zip.close();reject(streamError);return;}
          const chunks=[];
          const xml=/\.(?:xml|rels)$/i.test(entry.fileName);
          stream.on('error',error=>{zip.close();reject(error);});
          stream.on('data',chunk=>{
            actual+=chunk.length;
            if(actual>12*1024*1024)stream.destroy(Error('Workbook expands beyond limit'));
            else if(xml)chunks.push(chunk);
          });
          stream.on('end',()=>{
            if(xml)parts.set(entry.fileName,Buffer.concat(chunks));
            zip.readEntry();
          });
        });
      });
      zip.readEntry();
    });
  });
}

export async function readWorkbook(bytes, schema) {
  let worksheet;
  try {
    if(!bytes.length||bytes.length>workbookLimit) fail(400,'Excel 文件上限为 2 MiB。');
    worksheet=parseWorksheet(await workbookParts(bytes));
  } catch {
    fail(400,'无法读取这份 .xlsx。请使用模板或 Excel 汇出格式，并检查文件大小。');
  }
  try { return worksheetRows(worksheet,schema); } catch (error) { fail(400,error.message); }
}

// This writer emits one plain-text worksheet in an uncompressed ZIP. Formula-like
// prefixes are stored as literal strings and Excel never evaluates them.
const escapeXml = value => String(value ?? '').replace(/[&<>"']/g, char => ({
  '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&apos;'
}[char]));

function storeZip(parts) {
  const files = [], index = [];
  let offset = 0;
  for (const [path, xml] of Object.entries(parts)) {
    const name = Buffer.from(path);
    const data = Buffer.from(xml);
    const checksum = crc32(data);
    const entry = Buffer.alloc(30);
    entry.writeUInt32LE(0x04034b50);
    entry.writeUInt16LE(20,4);
    entry.writeUInt32LE(checksum,14);
    entry.writeUInt32LE(data.length,18);
    entry.writeUInt32LE(data.length,22);
    entry.writeUInt16LE(name.length,26);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50);
    record.writeUInt16LE(20,4);
    entry.copy(record,6,4,28);
    record.writeUInt32LE(offset,42);
    files.push(entry,name,data);
    index.push(record,name);
    offset += entry.length + name.length + data.length;
  }
  const directory = Buffer.concat(index);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(index.length/2,8);
  end.writeUInt16LE(index.length/2,10);
  end.writeUInt32LE(directory.length,12);
  end.writeUInt32LE(offset,16);
  return Buffer.concat([...files,directory,end]);
}

export function exportWorkbook(rows, worksheetTransform = value => value, columns = fields, sheetName = '考考你') {
  const sheetRows = [Object.values(columns), ...rows.map(row => Object.keys(columns).map(key => row[key]))];
  const sheet = sheetRows.map((row, index) => `<row r="${index+1}">${row.map((value, column) =>
    `<c r="${String.fromCharCode(65+column)}${index+1}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(value)}</t></is></c>`).join('')}</row>`).join('');
  const sheets = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const relationships = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const packageRelationships = 'http://schemas.openxmlformats.org/package/2006/relationships';
  return storeZip({
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
    '_rels/.rels': `<Relationships xmlns="${packageRelationships}"><Relationship Id="rId1" Type="${relationships}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `<workbook xmlns="${sheets}" xmlns:r="${relationships}"><sheets><sheet name="${escapeXml(sheetName)}" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="${packageRelationships}"><Relationship Id="rId1" Type="${relationships}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    'xl/worksheets/sheet1.xml': worksheetTransform(`<worksheet xmlns="${sheets}"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols><col min="1" max="3" width="40" customWidth="1"/><col min="4" max="7" width="18" customWidth="1"/></cols><sheetData>${sheet}</sheetData></worksheet>`)
  });
}
