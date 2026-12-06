const numbered = /^\s*(?:[（(]\s*\d+\s*[）)]|\d+\s*[.．、)）])\s*(.*)$/u;
const questionLabel = /^\s*(?:題目|题目|問題|问题|Q)\s*[:：]\s*/iu;
const answerLabel = /^\s*(?:參考答案|参考答案|答案|A)\s*[:：]\s*(.*)$/iu;
const explanationLabel = /^\s*(?:補充解釋|补充解释|解釋|解释|解析|說明|说明)\s*[:：]\s*(.*)$/u;

export function parseQuestionText(source) {
  const rows = [];
  let entry;
  let section;
  let separated = false;
  function finish() {
    if (!entry) return;
    const content = Object.fromEntries(Object.entries(entry.content).map(([key,value])=>[key,value.trim()]));
    const error = !content.question ? '缺少題目。' : !content.answer ? '缺少答案，請加上「答案：」。' : entry.error;
    rows.push({row:entry.row, content, ...(error ? {error} : {})});
    if (rows.length > 500) throw new Error('每次可匯入最多 500 筆題目。');
  }
  for (const [index, original] of source.split(/\r\n|\n|\r/u).entries()) {
    const line = original.trim();
    if (!line) {
      separated = true;
      continue;
    }
    const number = numbered.exec(line);
    const answer = answerLabel.exec(line);
    const explanation = explanationLabel.exec(line);
    if (number || questionLabel.test(line) || !entry || (separated && section !== 'question' && !answer && !explanation)) {
      finish();
      entry = {row:index+1, content:{question:'',answer:'',explanation:''}};
      section = 'question';
      if (!answer && !explanation) {
        entry.content.question = (number?.[1] ?? line).replace(questionLabel,'');
        separated = false;
        continue;
      }
    }
    if (answer) {
      if (section === 'answer' || entry.content.answer) entry.error = '同一題出現多個「答案」標記，請核對。';
      section = 'answer';
      entry.content.answer += (entry.content.answer ? '\n' : '') + answer[1];
    } else if (explanation) {
      section = 'explanation';
      entry.content.explanation = explanation[1];
    } else {
      entry.content[section] += '\n'+line;
    }
    separated = false;
  }
  finish();
  return rows;
}
