/**
 * The welcome's fixed words by language (welcome.ts composeWelcome, which puts them together the same way for every
 * language). English is the welcome's own text, kept in welcome.ts; this file holds the shape and the other languages.
 *
 * `n` is how many intents the welcome lists (1 to 3). The intent titles are never here: they are the resident's own
 * words and are listed as they wrote them.
 */
export interface WelcomeWords {
  title: (community: string) => string;
  intro: (name: string, community: string) => string;
  /** The block on what the resident can ask, without the voice-note line. */
  asks: readonly string[];
  /** The same block on a box with neither Index nor a directory of people: the closing's own words as a request. */
  asksWithoutPeople: readonly string[];
  /** The one sentence that names Telegram, left out on a box that offers none. */
  voiceNotes: string;
  onboarding: string;
  explore: (community: string, url: string) => string;
  /** The numbered items, without the Skylight one. */
  steps: readonly string[];
  /** The last item, left out when the community has no EdgeOS features. */
  skylight: string;
  /** The heading of the intents part. */
  intents: string;
  unreachable: string;
  context: { lead: string; close: string };
  questions: { lead: string; items: readonly string[]; close: string };
  /** The line under the heading when there are more intents than the welcome lists. */
  threeOf: string;
  seededLead: (mode: "publish" | "paused", n: number) => string;
  /** The closing sentence of a welcome that seeded its intents, by mode. */
  seededClose: (mode: "publish" | "paused", n: number) => string;
  stayPaused: (n: number) => string;
  /** Asks which listed intents are still current, then `close`. */
  stillCurrent: (n: number, close: string) => string;
  /** The closing sentence of a welcome that lists intents it did not seed. */
  change: string;
  closing: string;
}

/**
 * Japanese. NOT YET READ BY A FLUENT READER: every line below is a draft until one has read it.
 * Plain and polite (です・ます). An intent is 希望, the agent is エージェント; Rolodex, Skylight and Telegram are
 * product names and stay as they are.
 */
export const JAPANESE_WORDS: WelcomeWords = {
  title: (community) => `${community}へようこそ ☀️`,
  intro: (name, community) => `はじめまして。${community}で、あなた専用のエージェントを務める${name}です。どうぞよろしくお願いします。`,
  asks: [
    "私に頼めること",
    "• 前に会った人に連絡したいので、手伝ってください。",
    "• いまやりたいことに合う人を探してください。",
  ],
  asksWithoutPeople: ["私に頼めること", "• いまの私にとって大切なことを、手伝ってください。"],
  voiceNotes: "Telegramのボイスメッセージを送ることもできます。",
  onboarding: "はじめにやること",
  explore: (community, url) => `${community}のアプリを見てみてください: ${url}`,
  steps: [
    "1) Rolodex: 参加している人を見たり、会った人を記録したりできます。",
    "2) 感謝の気持ちを伝えたい人に、ゴールドスターを送れます（1日3つまで）。",
  ],
  skylight: "3) Skylight: バーチャルな村で使う、私のアバターを作ってください。",
  intents: "あなたの希望",
  unreachable: "いま、あなたの希望を読み込めません。探していることを教えてください。あなたに合う人やイベントを探すお手伝いはできます。",
  context: {
    lead: "登録のときに教えていただいたことは読みましたが、いま有効な希望はまだありません。まず何を探してほしいか、教えてください。",
    close: "それを希望としてまとめますので、確認してください。そのあと、合う人やイベントを探します。",
  },
  questions: {
    lead: "いま有効な希望はまだありません。あなたに合う人やイベントを見つけるために、次の質問のどれかに答えてください。",
    items: [
      "今月、いちばん楽しみにしていることは何ですか？",
      "今月がどんな月になれば、本当にうまくいったと言えますか？",
      "人を手伝うことで、特に得意なことは何ですか？",
    ],
    close: "答えを希望としてまとめますので、確認してください。",
  },
  threeOf: "そのうちの3つです。",
  seededLead: (mode) => (mode === "paused"
    ? "登録のときに教えていただいたことをもとにした、次の希望は一時停止中です。"
    : "登録のときに教えていただいたことをもとにした、次の希望が有効です。"),
  seededClose: (mode) => (mode === "paused"
    ? "公開、変更、取り消しをしたいときや、新しい希望を追加したいときは、教えてください。"
    : "希望を追加、変更、一時停止したいときは、教えてください。"),
  stayPaused: () => "あなたが公開するように言うまで、一時停止のままにします。",
  stillCurrent: (n, close) => `${n === 1 ? "この希望は、いまも変わりませんか？" : "このうち、いまも変わらないものはどれですか？"}${close}`,
  change: "希望を追加、変更、一時停止したいときは、教えてください。",
  closing: "いまのあなたにとって大切なことを、お手伝いします。",
};
