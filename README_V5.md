# 問問星球 V5 盤點與實作方案

基線為 GitHub `main` 的 `9084dd6`。正式首頁唯讀檢查為 HTTP 200。資料庫盤點依倉庫內的 SQL、Netlify 函式及測試，正式資料筆數、已套用遷移、Storage 物件及備份仍須由獲授權的維護者核對。

## V4 代碼與資料庫盤點

| 區域 | 已確認現況 | V5 改造 |
| --- | --- | --- |
| 前端 | `public/index.html`、`app.js`、`style.css` 提供星球首頁、房間邀請、雙人切換、分類、每日題、計分及歷史。瀏覽器還保存本機對局、工作枱草稿／收藏與抽題進度。 | 沿用星球插畫、卡片、響應式 CSS、文字跳脫與前端互動結構。首頁改為信箱、兩個模組及收藏。 |
| 出題和表演基礎 | `question-bank.js` 提供六類 150 題。`studio.js`、`library.js` 與 `server/rules.mjs` 支援題目草稿、文件出題及房間闖關。現行建置可打包可選本地模型。 | V5 入口只讀管理員發佈的題目，配對成員可寫單次問題。停用 V5 的舊題、分類、每日題和本地模型入口。 |
| API | Netlify 將 `/api/*` 交由 `server/api.mjs`。V4 使用房間碼與房間玩家 bearer token。房間更新用版本比較重試，向答題者隱藏尚未公開答案。 | 原 Netlify 路由分派到 `/api/v5/*`，共用部署環境判斷、有界請求讀取及錯誤處理。 |
| Supabase | `quiz_rooms` 存 JSONB 玩家、當前題、答案與歷史。房間 14 天到期，V4 只保留最近 60 條歷史並回傳最近 40 條。`quiz_documents`、`quiz_library_questions`、`quiz_challenges` 按房間關聯。原件進私有 `wenwen-documents-v4`。 | 新增 V5 資料表及權限。舊 API 和舊表供回滾及身份確認後封存。 |
| 舊資料時效 | 已發佈的 V4 有每小時清理排程，會移除到期房間文件、上傳逾時索引及其關聯題。V4 本機資料只在原瀏覽器。 | V5 分支停用舊定期清理。正式切換前先備份資料表與私有物件，再確認舊 API 的保留期及存取方式。 |
| 測試基線 | V4 13 項通過，涵蓋答案遮蔽、跨房及文件權限、並行版本、續玩、部署隔離、文件解析、題庫與建置。 | 現有測試保留，另加 Auth／RLS、Excel、問答流程及遷移驗收。 |

GitHub 上的 [既有 V5 原型 PR](https://github.com/wangt7670-lab/wenwen-xingqiu/pull/4) 還未合併。可沿用原型的登入通道、Excel 安全解析、管理表單與介面元件。該分支也包含其他未合併玩法及公開題檔，V5 新分支從 V4 `main` 開始，逐項移植所需部分。公開題檔的 `Q001–Q100` 標記來自前次對話的 100 題。首批採獨立管理匯入，`Q062`、`Q064` 預設草稿，原 250 題題檔不進 V5 靜態資產。

## V5 架構

- 首頁可直接查看本機舊題與收藏。固定雙人空間可用個人專用連結開啟，沿用原有 Supabase Auth UUID 以及已保存的紀錄。「考考你」統一從共享題庫抽題，管理員可匯入 Excel、CSV UTF-8 或批量貼上題目。Netlify 以成員 JWT 呼叫 Supabase RPC，驗證有效工作階段、固定成員、角色和資料所有權。使用者資料表開啟 RLS 且拒絕直接查表。
- 問答以題庫、寄出快照、作答、留言／反問、收藏及個人讀取狀態儲存。抽題與系列順序由資料庫交易管理。每輪共用抽題紀錄，自寫題目可自由文字作答。收件人在提交前只收到題幹，提交後才取得答案及解釋；收藏與歷史不影響抽題進度。
- Excel 流程共用受限的 ZIP／XML 讀取器及工作簿匯出。預覽先查必填、重複、公式、順序與狀態。管理員勾選新增題後才提交，格式錯列可逐列修正。新版題目保留已發題快照。
- 表演沿用同一種雙人收發流程，作品版本、人工評價與素材可見性獨立保存。文字硬規則顯示實際字數、句數、禁用詞位置及待核對項目。語義與五維評價來自同伴或使用者主動貼回的外部意見。
- 信箱用前景受控輪詢及交互後即時重讀，可跨裝置異步使用。預覽必須通過與正式資料庫不同的主機檢查。

## 非破壞式 migration 與回滾

1. 版本化 SQL 新增 `quiz_v5_*` 表及 RPC，每份遷移在交易內生效。保留 `quiz_rooms`、`quiz_documents`、`quiz_library_questions`、`quiz_challenges`、其關聯及 V4 bucket。基準 `schema.sql` 與既有遷移維持原樣。
2. 隔離環境用合成房間、合成帳戶與私有檔案，對照遷移前後筆數、主鍵與物件大小。正式切換另行安排，先取得一致的 SQL 備份及獨立 Storage 物件備份，再在受控環境演練還原。
3. V4 暱稱、玩家 UUID 與房間碼不能證明和 V5 Auth UUID 的關係。由維護者核對每個房間的兩位舊玩家再建立明確映射；只在映射確認後複製可公開的已完成問答到雙人歷史，保留來源鍵與快照供對帳。未確認的房間、人員、未作答題目、文件原件與闖關進度保留原處。瀏覽器草稿、收藏和本機歷史在原裝置上逐一匯出確認，不上傳房間憑證。
4. 回滾使用原 Netlify 發佈版本，保留兩代資料與音檔。回滾至 V4 前需處理原版文件清理排程，避免復原介面時同時重啟清理。現有 V5 寫入待後續重新切換時繼續使用。

## 預計檔案改動

| 階段 | 檔案 |
| --- | --- |
| P0 | 修改 `public/index.html`、`server/api.mjs`、`server/deployment.mjs`、`package.json`、`package-lock.json`、`.env.example`，沿用 `public/style.css`。新增 `public/v5.js`、`public/v5.css`、`public/v5-admin.js`、`public/v5-fields.js`、`server/v5-api.mjs`、`server/v5-excel.mjs`、版本化 SQL、Excel 範本與測試。舊房間、預設題庫和本地模型與新入口脫鉤。 |
| P1 | 新增表演與素材庫前端模組、三模式限制驗證與版本比較、表演工作簿欄位、作品／批改／素材 SQL 及測試。 |
| P2 | 新增手機錄音模組與私有 Storage 遷移、表演擴展、版本播放、異步接龍、作品收藏和成長紀錄測試。 |

## P0／P1／P2 驗收

| 階段 | 可驗收成果 |
| --- | --- |
| P0 固定雙人與考考你 | 首頁可直接作答與收藏。雙人成員開啟個人專用連結後即可跨裝置收發，管理員可下載 Excel 範本、預覽、草稿／發佈、管理、匯出、增量與外部 ID 更新。獨立匯入 100 題，第 62、64 題待審。系列從首題開始，提交後依序續玩，抽完可重開。自由文字回答、反問、收藏及歷史。 |
| P1 故事三模式 | 管理員匯入表演挑戰。三句骨架、感官改寫、限時拼圖每次出一題，即時檢查字數、句數、禁用詞，語義標待同伴核對。五維各 0–20、逐句意見、外部評語貼回、保留首版及後續修改並比較。私有素材可標籤、分享、挑選轉成練習。 |
| P2 錄音及表演擴展 | 手機錄製、授權失敗回退、上傳重試、異地播放和重錄版本。幽默、演講、故事接龍／變形及聽眾追問。作品收藏、成長紀錄和備份。 |

所有訓練從玩家操作開始。故事教練的「角色」和逐句批改格式是外部提示詞及人工表單依據。站內自動處理限於可驗證規則。

## 安全驗收

- Auth 與 RLS 以匿名、未配對 Auth 帳戶、成員和管理員驗證 API、直連 PostgREST 及登出後的舊 JWT。分別核對新、舊兩代資料。
- 以同一題追蹤抽題、信箱、歷史、答題及答案揭曉；比對實際 JSON。用同時抽題／提交及重試驗證交易一致性。
- Excel 驗證公式、欄名、壓縮／行數、重複外部 ID、逐列錯誤、增量覆蓋與歷史不變。玩家直接呼叫匯入、匯出、編輯和發布都應被拒。
- 作品驗證作者與收件人、草稿與共享、舊版本保留、人工／外部來源。私有錄音先驗證未登入、第三帳戶和直接 Storage URL，另測 iPhone Safari、Android Chrome，並實測權限拒絕和斷線重傳。

## P0 部署與操作

1. 本機用 Node.js 22.13 或以上執行 `npm ci`、`npm test`、`npm run build`。需要驗收雙人同步時，讓 Netlify Dev 連接本機或專用驗收 Supabase，使用 `.env.example` 所列變數。
2. 新的隔離驗收庫先套用 `supabase/schema.sql`，再按檔名順序執行 migrations。考考你使用 `quiz_v5_*` 表與 RPC。先前的預覽原型採用 `v5_*` 表，遷移會複製相容的成員、題庫、問答、留言及收藏。原型的表及表演資料保留，缺號的系列後續題會在管理頁待審。連環題等待作答期間可繼續抽一般題。
3. 在驗收庫的 Supabase Authentication 停用公開註冊，管理員確認兩個預先配置的 Auth 成員。後端在驗收庫 SQL Editor 設定兩個已核對的 Auth UUID，slot 1 擁有管理權限。

   ```sql
   insert into public.quiz_v5_members (user_id, slot, display_name) values
     ('ADMIN_AUTH_UUID'::uuid, 1, '管理員暱稱'),
     ('PARTNER_AUTH_UUID'::uuid, 2, '搭檔暱稱');
   ```

4. Netlify Deploy Preview 的 Functions 啟用 `PREVIEW_SUPABASE_URL`、`PREVIEW_SUPABASE_SECRET_KEY`、`PREVIEW_SUPABASE_PUBLISHABLE_KEY` 和 `PRODUCTION_SUPABASE_HOST`。預覽庫和正式庫須有各自的主機與金鑰。驗證 `/api/v5/config` 回傳驗收庫 URL 及公開金鑰。驗收時保留 `ENABLE_V4_DOCUMENT_CLEANUP=false`。
5. 兩位成員各自開啟一條專用連結。管理員開啟「考考你」的「管理題庫」，可下載空白範本、匯入 Excel／CSV 或批量貼上。欄位空白的狀態預設發佈，首批工作簿明確標示的 `Q062`、`Q064` 維持待審。確認匯入前可勾選新增、略過重複及修正錯列。
6. 用兩個獨立驗收帳戶重走抽題預覽、A 寄出、B 收件及提交、揭曉、反問、收藏與離開雙人空間。額外用第三個 Auth 帳戶核對存取拒絕，使用管理員及成員分別試匯入與匯出，核對過往快照仍可閱讀。用全新瀏覽器直接開啟首頁，驗證本機模式可以作答、收藏及重新整理。

### 將本機舊題帶入共享題庫

用保存舊題的同一個瀏覽器、同一個網站網址開啟管理員專用連結。在「考考你」展開「管理題庫」，選「帶入本機舊題」並預覽。題庫來自 `localStorage` 的 `wenwen-v5-local-catalog`。補上缺少的答案，勾選要共享的新增題後確認匯入。本機題庫、抽題輪次和作答紀錄留在原來的瀏覽器。

### 發出雙人空間專用連結

在受信任的管理端，對已確認的成員電郵執行以下程式。使用對應環境的 Supabase 伺服器金鑰和網站入口網址。每條連結可兌換一次，請私下交給該成員。完成後，該瀏覽器會沿用 Supabase 工作階段。

```js
import { createClient } from '@supabase/supabase-js';

const supabase = createClient(supabaseUrl, serverKey, {auth:{persistSession:false}});
const {data, error} = await supabase.auth.admin.generateLink({type:'magiclink', email:memberEmail});
if (error) throw error;
if (data.user.id !== expectedMemberId) throw Error('成員身分不符');
const link = new URL(siteUrl);
link.hash = new URLSearchParams({private:data.properties.hashed_token}).toString();
```

## 舊房間歷史對應

取得備份並人工核對房間後，維護者可在同一個資料庫交易執行下列步驟。必須核對每個舊 UUID 屬於哪個 V5 帳戶。已配對的舊房間可在 V5「V4 歷史問答」閱讀已完成內容。舊房間憑證、未答題目及原始文件留在原有儲存。這個操作可重跑，會回傳新複製的問答數。

```sql
begin;
insert into public.quiz_v5_legacy_members (room_code, legacy_player, member_id) values
  ('ROOMCODE', 'V4_FIRST_PLAYER_UUID'::uuid, 'MATCHED_V5_AUTH_UUID'::uuid),
  ('ROOMCODE', 'V4_SECOND_PLAYER_UUID'::uuid, 'OTHER_V5_AUTH_UUID'::uuid);
select public.quiz_v5_copy_room('ROOMCODE');
commit;
```

首次核對映射後，重跑時只執行 `quiz_v5_copy_room`。正式資料保留、盤點與備份由有現有專案權限的維護者於切換前完成。回滾時恢復 V4 發佈版本，保留 V5 資料表及兩批備份，並在恢復 V4 排程前核對舊文件保留安排。

Supabase 設定參考 [產生專用連結](https://supabase.com/docs/reference/javascript/auth-admin-generatelink)、[工作階段](https://supabase.com/docs/guides/auth/sessions)和 [RLS](https://supabase.com/docs/guides/database/postgres/row-level-security)。

## 表演游戏验收

- 「请开始你的表演」提供单人开演、同一设备轮流对戏，以及固定成员用专用链接进入的异步对戏。四款游戏各有三个回合，重新挑战会保留原卡片并另存版本。
- 单人草稿和作品保存在当前浏览器，录音保存在 IndexedDB。通过「分享给另一半」主动提交后，作品才会出现在双方的「双人作品与邀请」。远程对戏按需同步已提交的回合。
- 单人和双人使用同一套内置卡片。固定成员还能使用管理员加到共享卡库的卡片。管理员在表演页下载 Excel 模板，填写游戏、卡片类型和卡片内容后预览导入。
- 隔离数据库需包含 `20261206071846_stage_games.sql`。新表保存共享卡片及双方可见的对戏与主动分享作品。内置卡片、计时和救场提示采用规则，无评分接口。
