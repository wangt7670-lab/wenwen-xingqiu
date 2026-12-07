export const games = {
  story:{name:'剧情失控',hint:'把意外接进故事里',seconds:60,types:{
    opening:['末班地铁进站，车门打开后，走出来的是十年前的你。','搬家当晚，收到一封写着新家还没发生过的事的信。','一只猫每天都在同一时间给失物招领处送来一张车票。'],
    event:['重要线索原来是送错地址的快递。','停电十秒后，一位熟人叫不出你的名字。','反派突然提出一个让主角难以拒绝的合作。'],
    rescue:['让配角发现一个前面出现过的物件。','暂停解释，让主角先做一个小决定。']
  }},
  court:{name:'荒谬法庭',hint:'为一件离谱的事辩护',seconds:60,types:{
    case:['一台闹钟被控擅自延长周一。','一只鸽子被控把全城导航改成「到了再说」。','一家面包店被控在下雨前提前卖光甜甜圈。'],
    side:['你是被告的辩护人。','你代表受影响的邻居提出指控。'],
    rebuttal:['对方主张大家都默许了这件事。','关键证人的说法前后不一致。','如果这次破例，下一次该怎么处理？'],
    evidence:['一张提前一天盖章的收据。','一段只有背景声、没有人声的录音。','三份内容相同、署名各异的笔录。'],
    rescue:['先区分已经证实的事实和你方的推断。','指出证据能证明哪一点，再说明它的局限。']
  }},
  sales:{name:'离谱推销员',hint:'把奇怪商品卖出道理',seconds:45,types:{
    product:['一把只能在室内打开的雨伞','一只随时改变方向的指南针','一个有礼貌却永远慢五分钟的闹钟'],
    customer:['总是赶时间的快递员','极简主义博主','习惯把每笔开支记到小数点后两位的人'],
    feature:['每使用一次会赠送一句毫无帮助的鼓励','可以折叠成一张无法贴邮票的明信片','能在关键时刻发出平静的掌声'],
    question:['我现在不买，明天会多得到什么？','如果送给讨厌我的人，你能保证什么？','用十个字说出它比白送更划算的理由。','有什么具体场景是我愿意每天使用它的？'],
    rescue:['少讲一个功能，举一个顾客今天就能遇到的场景。','先承认一个缺点，再解释哪些人反而会需要它。']
  }},
  persona:{name:'人设崩塌',hint:'让角色在突发事件里站得住',seconds:60,types:{
    role:['极度谨慎却刚拿到麦克风的图书管理员','对每件东西都坚持先道歉的博物馆保安','把任何争执都当成烹饪比赛的裁判'],
    scene:['你需要说明为什么会议室里多了一扇门。','你在候车厅遇到正在采访你的记者。','你必须安抚一桌等餐很久的客人。'],
    limit:['不能说「我不知道」。','回答前必须复述对方话里的一个词。','讲话像是在给第一次来的人指路。'],
    event:['你的老同学突然揭露你最怕的事。','对方当众要求你放弃原来的决定。','你以为没人的话筒一直开着。'],
    rescue:['让角色先做一个符合身份的小动作。','用角色的口吻承认变化，再说下一步。']
  }}
};

export const cardLabels = {opening:'开场',event:'事故',rescue:'救场',case:'案件',side:'立场',rebuttal:'反驳',
  evidence:'证据',product:'商品',customer:'顾客',feature:'卖点',question:'刁钻问题',role:'角色',scene:'场景',limit:'限制'};

export function createStage({game,mode,timed,cards=[],random=Math.random}) {
  if (!Object.hasOwn(games,game) || !['solo','local-duet','remote-duet'].includes(mode)) throw new Error('请选择一款游戏。');
  const data = games[game];
  const pools = Object.fromEntries(Object.entries(data.types).map(([type,values]) =>
    [type,[...new Set([...values,...cards.filter(card=>card.game===game && card.type===type).map(card=>card.text)])]]));
  const draw = type => {
    const pool = pools[type];
    return pool.splice(Math.floor(random()*pool.length),1)[0];
  };
  const drawCard = type => `${cardLabels[type]}　${draw(type)}`;
  const rounds = {
    story:()=>[
      ['接上开场','写下或说出故事接下来发生什么。',[]],
      ['事故发生','把这张事故卡接进刚才的剧情。',[drawCard('event')]],
      ['说出结局','把最后的意外和前面的线索连起来，完成结局。',[drawCard('event')]]],
    court:()=>[
      ['开场陈词','说明你方主张。',[]],
      ['临场反驳','回应反驳，并解释新证据支持哪一方。',[drawCard('rebuttal'),drawCard('evidence')]],
      ['结案陈词','总结你方理由，并回应最后一项证据。',[drawCard('evidence')]]],
    sales:()=>[
      ['开场推销','用这个卖点打动指定的顾客。',[]],
      ['顾客质疑','回应顾客的问题，接着推销。',[drawCard('question')]],
      ['成交提案','回应最后一个问题，再给出具体的购买提案。',[drawCard('question')]]],
    persona:()=>[
      ['进入角色','按角色、场景和限制开始表演。',[]],
      ['突发事件','保持人设，回应新状况。',[drawCard('event')]],
      ['人设考验','保持角色声音，按照新增限制完成情境。',[drawCard('event'),drawCard('limit')]]]
  };
  const setup = {story:['opening'],court:['case','side'],sales:['product','customer','feature'],persona:['role','scene','limit']};
  const setting = setup[game].map(drawCard);
  const plan = rounds[game]().map(([label,prompt,events])=>({label,prompt,events}));
  const rescue = Array.from({length:Math.min(4,pools.rescue.length)},()=>draw('rescue'));
  return {id:crypto.randomUUID(),game,mode,timed:Boolean(timed),setting,plan,rescue,turns:[],
    createdAt:Date.now(),draft:'',deadline:timed ? Date.now()+data.seconds*1000 : null};
}

export function commitStageTurn(run,{text='',audio=null,hint=''}, now=Date.now()) {
  if (run.turns.length >= run.plan.length) throw new Error('这一局已经结束。');
  const clean = text.trim();
  if (!clean && !audio) throw new Error('请写一段文字或完成录音。');
  if (clean.length > 4000) throw new Error('每回合文字最多 4000 字。');
  const turns = [...run.turns,{text:clean,audio,hint,time:now}];
  return {...run,turns,draft:'',currentAudio:null,currentHint:'',
    deadline:run.mode !== 'remote-duet' && run.timed && turns.length < run.plan.length ? now+games[run.game].seconds*1000 : null};
}

export function stageTurnPlayer(index) {
  return index%2+1;
}
