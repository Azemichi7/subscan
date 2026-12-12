# ADR 0005: 公開先のオーナーは「このツール専用の無料 Organization」とする

- 日付: 2026-12-09
- 状態: 採用（テックリードの裁定。ADR 0003 の**範囲内の選択**であり、POの新規承認は求めない）
- 関連: `docs/adr/0003-hosting-github-pages.md`（ホスティング先の決定。本ADRはその**どのオーナーの下に置くか**を決める） /
  `docs/adr/0002-ios-data-persistence.md`（オリジンとデータ保存の関係） /
  `docs/decisions.md` #87・#88・#89
- きっかけ: POより「GitHubは新しく別のアカウントを作ったほうがいいか、既存のでいいか」（2026-12-09）

---

## 決定

1. **2つ目の無料個人アカウントは作らない。** 既存の個人アカウントを使う
2. **そのアカウントを所有者として、無料の Organization を1つ作り、リポジトリはその下に置く**
3. **その Organization はこのツール専用**とし、他のPagesサイトを同じ Organization に置かない
4. **2要素認証は所有者である個人アカウント側にかける**（ADR 0003 の対策1はそのまま有効）

公開URLは `https://<組織名>.github.io/<リポジトリ名>/` になる。
POの操作手順は `docs/RELEASE.md`（1-1・1-4・2章・4章）。

---

## なぜ2つ目の個人アカウントを作らないのか

GitHubの利用規約（GitHub Terms of Service / B. Account Terms, 3. Account Requirements）に
**"One person or legal entity may maintain no more than one free Account"** と明記されており、
「仕事用」「クライアント用」「ツール用」といった**例外は書かれていない**
（機械アカウントの例外のみが併記されている）。
GitHub自身のドキュメントも、個人の用途で複数の個人アカウントがある場合は
**"We recommend using only one personal account to manage both personal and professional repositories"**
として統合を勧めている。

- 出典: https://docs.github.com/en/site-policy/github-terms/github-terms-of-service
- 出典: https://docs.github.com/en/account-and-profile/how-tos/account-management/merging-multiple-personal-accounts

規約に反した状態での運用は `RULES.md` 最優先原則2（安全性が担保されたものしか使わない）に抵触する。
**実害の形まで書くと: 凍結された時点で配信が止まり、POのiPhoneのアプリは更新を受け取れなくなる**
（オフラインキャッシュで当面は開くが、以後どの波も届かない）。
「たぶん見逃される」で進める対象ではない。

---

## なぜ Organization なのか

### (a) オリジンの分離（これが主たる理由）

GitHub Pages のプロジェクトサイトのURLは **`http(s)://<owner>.github.io/<repositoryname>`** で、
**同じオーナーのPagesサイトはすべて同じオリジン（`<owner>.github.io`）を共有する**。

- 出典: https://docs.github.com/en/articles/about-github-pages

ブラウザのデータ保存（localStorage / Cache Storage / Service Worker の登録）は**オリジン単位**なので、
このアプリを個人アカウントの下に置くと、**同じ個人アカウントにある（または今後作る）
別のPagesサイトのJavaScriptから、このアプリに入れた契約情報を読み出せる。**
`js/store.js` は localStorage に、`sw.js` は Cache Storage に書くので、どちらも同じ入れ物の中にある。

**これは机上のリスクではなく、このプロジェクトで実際に踏んでいる。**
波2のレビューで `sw.js` の `activate` が同一オリジンの他サイトのキャッシュまで削除する欠陥が見つかり、
削除対象を接頭辞 `subscan-` に限定する修正を入れた（`docs/decisions.md` の該当記録 / T-003 条件11）。
あのときは「他サイトのデータをこちらが壊す」向きだったが、**逆向き（他サイトがこちらを読む）は
アプリ側の実装では防げない。** オリジンを分けるしかない。

Organization は別のオーナーなので `<組織名>.github.io` という**別のオリジン**になり、この経路が消える。

POは「他にPagesサイトがあるか分からない」と回答した。
**全リポジトリを見て回って「今は無い」を確認するより、今後も混ざらない形にするほうが安い**
（確認は一度きりしか効かず、将来の1個で崩れる）。

### (b) 規約違反にならない

Organization は2つ目の個人アカウントではない。所有者は既存の個人アカウントであり、
ログインも個人アカウントで行う。組織用のパスワードは存在しない。

### (c) 課金は発生しない

GitHub Pages は**公開リポジトリなら無料プランで使える**。
個人の GitHub Free に "GitHub Pages in public repositories" が含まれ、
**GitHub Free for organizations は個人の Free の機能一式を含む**（公開リポジトリは無制限）。
非公開リポジトリでのPagesだけが有料プランの機能である。

- 出典: https://docs.github.com/en/get-started/learning-about-github/githubs-plans

→ `RULES.md` 1章（課金しない）に抵触しない。**作成時に有料プランを選ばないこと**が唯一の注意点で、
手順書（`docs/RELEASE.md` 1-4）に「無料の方を選ぶ」「支払い情報の入力画面が出たら手を止める」を明記した。

---

## ADR 0003 の「唯一の実質的リスク」の訂正

ADR 0003 は「ホスティングを使うことで新たに生まれる唯一の実質的リスクは**アカウント乗っ取り**」と書いた。
**本ADRで、2点目として「同一オーナーのPagesサイトとのオリジン共有」を加える。**
ADR 0003 の本文は当時の判断記録として残し、`docs/adr/0003` の末尾に本ADRへの参照を追記した。

| # | リスク | 対策 | 残るか |
|---|---|---|---|
| 1 | GitHubアカウントの乗っ取り（POのiPhoneで動くコードを差し替えられる） | 個人アカウントの2要素認証（パスキー推奨）/ 使い回さないパスワード / Personal Access Token を作らない | **残る。** Organization にしても下がらない（所有者の個人アカウントが鍵） |
| 2 | 同一オーナーの他のPagesサイトから、このアプリのデータを読み出される | **このツール専用の Organization に置いてオリジンを分ける**（本ADR） | この Organization に他のPagesサイトを置かない限り消える（`docs/decisions.md` #89） |

**順位は変えない。** 1のほうが重い（コードの差し替えはデータの読み出しを含む）。
2を塞いだからといって1の対策を緩めてよいわけではなく、手順書の 1-3 は引き続き必須手順である。

---

## 検討した代替案（採らない理由つき）

| 案 | 内容 | 採らない理由 |
|---|---|---|
| A | 既存の個人アカウントの下にそのまま置く | オリジン共有が残る。POは「他にPagesサイトがあるか分からない」ので、現時点で安全だとも言えない |
| B | 2つ目の無料個人アカウントを作る | 規約違反（上記）。`RULES.md` 最優先原則2に抵触 |
| C | 個人アカウントの全リポジトリを見て、Pagesが無いことを確認して A にする | 確認は一度きりしか効かない。将来Pagesサイトを1つ作れば崩れ、**崩れたことに誰も気付かない** |
| D | 独自ドメインを取ってオリジンを分ける | **課金が発生する**（`RULES.md` 1章）。却下 |
| E | Cloudflare Pages / Netlify などへ移す | サービスを増やさない原則（ADR 0003 の代替案節）。オリジン分離は Organization で足り、移行コストに見合わない |

---

## 残る限界（直さないと決めたもの）

- **この Organization に別のPagesサイトを置けば、同じ問題がそのまま再発する。**
  機械的な歯止めは無い（GitHub側の設定で禁止できない）。
  歯止めは手順書の 1-5 / 2-2 と、7章「やってはいけないこと」の2行だけ（`docs/decisions.md` #89）
- **組織名は公開される。** 本名・勤務先と結びつく名前を避けるかはPOの判断。
  手順書 1-4 の手順3に、**名前を決める前に**気付けるよう注記を置いた
- **組織名・リポジトリ名をあとから変えると公開URLが変わり、別オリジンになるため
  iPhoneに入力済みのデータが見えなくなる。** これも手順書 1-4 と7章に書いた

---

## 追記（2026-12-11 / テックリード）: 公開リポジトリに「付随して」公開されるもの

**本ADRと ADR 0003 は、公開されるものとして「HTML / CSS / JS / アイコン」＝配信物の中身しか数えていなかった。**
POの質問（「GitHubに登録するメールは Claude のアカウントと同じものがよいか」2026-12-11）を調べる途中で、
**手順書に抜けが1件**見つかったため、ここに列挙を足す。

> **公開リポジトリで公開されるのはコードだけではない。「誰がいつ何をしたか」の記録も公開される。**

POの操作（GitHubのWeb画面からのアップロード）も**コミット**になるため、次が一緒に公開される。

| 付随して公開されるもの | 扱い | 置き場所 |
|---|---|---|
| **コミットの作者メールアドレス** | **手順書に書く。** Settings → Emails の `Keep my email addresses private` を**最初のアップロードより前に**入れる（入れると noreply になる）。**あとからでは手遅れ** | `RELEASE.md` 1-6（新設）/ 3章冒頭 / 3-5 / 1-8 / 7章 / 裁定#90 |
| **コミットの作者名（ユーザー名・プロフィールの表示名）** | **手順書に書く。** 本ADRの「組織名は公開される」への手当て（個人と結びつかない組織名）が、**コミットの作者から個人アカウントに辿れることで素通しになる** | `RELEASE.md` 1-6 / 裁定#92 |
| **コミットの時刻** | **受容。** 消すには履歴の書き換えが必要で `RULES.md` 2章が禁止。読めるのは作業した時間帯まで | 裁定#92（手順書には1行だけ） |
| **Contributors / Insights の活動** | **受容。** コミット一覧から分かること以上を増やさない | 裁定#92 |
| **組織のメンバー一覧** | **手当て不要。** GitHubの既定でメンバーシップの可視性は private | 裁定#92 |
| **組織のプロフィールの Email 欄** | 任意の欄なので**空のままにする**（作成時に聞かれる連絡先のメールとは別の欄） | `RELEASE.md` 1-6 |
| **履歴に入ったファイル** | **手順書の記述を訂正した。** 「含めてしまったらファイル一覧から削除する」は**履歴に残る分を直せない**。削除は配信を止めるだけで、未使用なら作り直し、使用後は停止して報告 | `RELEASE.md` 3-1 / 裁定#91 |

**リスク表への追加はしない。** 上のどれも「ホスティングを使うことで生まれるリスク」1・2
（アカウント乗っ取り / 同一オーナーのオリジン共有）とは別の軸で、
**公開リポジトリを選んだこと（ADR 0003 / 裁定#3）から当然に出てくる帰結**である。
重さの順位も変わらない（1 ＞ 2 ＞ 本追記）。

- 裁定: `docs/decisions.md` #90（メールの選択は無関係 / 問題は履歴に残ること / 順番が本質）
  / #91（事後に消せないことの受容）/ #92（時刻・活動・メンバー一覧の切り分け）
- 一次情報: https://docs.github.com/en/account-and-profile/how-tos/email-preferences/setting-your-commit-email-address
  / https://docs.github.com/en/account-and-profile/reference/email-addresses-reference
  / https://docs.github.com/en/github/setting-up-and-managing-your-github-user-account/managing-email-preferences/blocking-command-line-pushes-that-expose-your-personal-email-address
  / https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/removing-sensitive-data-from-a-repository
  / https://docs.github.com/en/account-and-profile/how-tos/contribution-settings/troubleshooting-missing-contributions
  / https://docs.github.com/en/account-and-profile/concepts/organization-membership
  / https://docs.github.com/en/account-and-profile/concepts/personal-profile
