import { SaxesParser } from 'saxes';
import { quizFields as fields, quizRequired as required } from './v5-fields.js';

function invalidWorksheet(message) {
  throw new Error(message);
}
function xml(bytes,events) {
  if(!bytes)throw Error('Missing workbook part');
  const parser=new SaxesParser({xmlns:true});
  parser.on('doctype',()=>{throw Error('Unexpected workbook doctype');});
  for(const [event,handler] of Object.entries(events))parser.on(event,handler);
  parser.write(new TextDecoder('utf-8', {fatal:true}).decode(bytes)).close();
}

const attribute=(tag,name)=>tag.attributes[name]?.value;
const headerAliases = {
  question:['問題','问题','題目'], answer:['答案','參考答案'],
  explanation:['解釋','解析','解释','補充解釋'], series_id:['連續題組'],
  sequence:['顺序','順序','題組順序'], status:['狀態'], external_id:['外部編號']
};

export function parseWorksheet(parts) {
  let firstId,target;
  xml(parts.get('xl/workbook.xml'),{opentag:tag=>{
    if(tag.local==='sheet'&&!firstId)firstId=Object.values(tag.attributes).find(value=>value.local==='id'&&value.uri.endsWith('/relationships'))?.value;
  }});
  if(!firstId)throw Error('Workbook has no worksheets');
  xml(parts.get('xl/_rels/workbook.xml.rels'),{opentag:tag=>{
    if(tag.local==='Relationship'&&attribute(tag,'Id')===firstId&&attribute(tag,'TargetMode')!=='External')target=attribute(tag,'Target');
  }});
  const path=target?.startsWith('/')?target.slice(1):'xl/'+(target??'');
  if(!/^xl\/worksheets\/[\w.-]+\.xml$/.test(path))throw Error('Invalid worksheet path');
  const shared=[];
  let item='',reading=false;
  if(parts.has('xl/sharedStrings.xml'))xml(parts.get('xl/sharedStrings.xml'),{
    opentag:tag=>{if(tag.local==='si')item='';if(tag.local==='t')reading=true;},
    text:value=>{if(reading)item+=value;},
    closetag:tag=>{if(tag.local==='t')reading=false;if(tag.local==='si')shared.push(item);}
  });

  const rows=new Map();
  let cell,field;
  const invalid=Symbol('not a plain Excel cell');
  xml(parts.get(path),{
    opentag:tag=>{
      if(tag.local==='c')cell={reference:attribute(tag,'r'),type:attribute(tag,'t'),value:'',formula:false};
      if(cell&&['v','t'].includes(tag.local))field=tag.local;
      if(cell&&tag.local==='f')cell.formula=true;
    },
    text:value=>{if(cell&&field)cell.value+=value;},
    closetag:tag=>{
      if(tag.local===field)field=null;
      if(tag.local!=='c'||!cell)return;
      const {reference,type,value,formula}=cell;
      cell=null;
      if(!value&&!formula)return;
      const match=reference?.match(/^([A-Z]{1,3})([1-9]\d{0,6})$/);
      if(!match)throw Error('Invalid cell position');
      const [,column,position]=match;
      const row=Number(position);
      let plain=invalid;
      if(!formula) {
        if(type==='s')plain=shared[Number(value)]??invalid;
        else if(type==='inlineStr'||type==='str')plain=value;
        else if((!type||type==='n')&&Number.isFinite(Number(value)))plain=Number(value);
      }
      if(!rows.has(row))rows.set(row,new Map());
      if(rows.get(row).has(column))throw Error('Duplicate cell position');
      rows.get(row).set(column,plain);
      if(rows.size>10001||rows.get(row).size>100)throw Error('Workbook has too many cells');
    }
  });
  return rows;
}

function canonicalHeader(value) {
  return typeof value==='string' ? value.trim().normalize('NFKC').replace(/\s+/gu,'') : '';
}

export function worksheetRows(worksheet, schema = {fields, required, aliases:headerAliases}) {
  const {fields,required,aliases = {}} = schema;
  const columns=new Map();
  for(const [index,cell] of worksheet.get(1)??[]) {
    const heading=canonicalHeader(cell);
    const key=Object.keys(fields).find(field=>field===heading.toLowerCase() ||
      canonicalHeader(fields[field])===heading || aliases[field]?.includes(heading));
    if(!key)continue;
    if(columns.has(key)) invalidWorksheet(`表头重复。${fields[key]}`);
    columns.set(key,index);
  }
  const missing=required.filter(key=>!columns.has(key)).map(key=>fields[key]);
  if(missing.length) invalidWorksheet(`缺少必填字段。${missing.join('、')}`);
  const rows=[];
  for(const [number,row] of [...worksheet.entries()].sort(([a],[b])=>a-b)) {
    if(number===1)continue;
    const cells=[...columns].map(([key,index])=>[key,row.get(index)??null]);
    const unsupported=[...row.values()].some(value=>typeof value!=='string'&&typeof value!=='number');
    if(!unsupported&&cells.every(([,value])=>value==null||(typeof value==='string'&&!value.trim()))) continue;
    if(rows.length===500) invalidWorksheet('每次最多导入 500 条。');
    const invalid=cells.find(([,value])=>value!=null&&typeof value!=='string'&&typeof value!=='number');
    if(unsupported) rows.push({row:number,error:invalid?`「${fields[invalid[0]]}」请使用纯文本或数字。`:'请删除这行的公式或不支持的单元格。',
      content:Object.fromEntries(cells.filter(([,value])=>typeof value==='string'||typeof value==='number'))});
    else rows.push({row:number,content:Object.fromEntries(cells)});
  }
  return rows;
}

