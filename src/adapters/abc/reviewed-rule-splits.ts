/**
 * Human-reviewed segmentation only. These definitions do not approve extracted
 * facts for publication. A definition is valid only for the exact official URL
 * and full-page evidence hash recorded here; changed evidence fails closed.
 */
export type ReviewedRuleSplitDefinition = {
  readonly review_id: string;
  readonly source_url: string;
  readonly evidence_hash: `sha256:${string}`;
  readonly leading_evidence_fragments: readonly string[];
  readonly children: readonly {
    readonly source_rule_key: string;
    readonly heading: string;
    readonly evidence_fragments: readonly string[];
  }[];
  readonly trailing_evidence_fragments: readonly string[];
};

export const reviewedRuleSplits = [{
  review_id: "abc-jdshfq20260710-v1",
  source_url: "https://www.abchina.com/cn/CreditCard/Special0ffers/All/jdshfq20260710.htm",
  evidence_hash: "sha256:3cd448dbda08d7bfb1586ef447363e67c114ed47bbf5c267c52d25850cd5ac34",
  leading_evidence_fragments: [
    "活动期间，用户在京东商城PC/APP端购买指定实物商品（特例商品除外，见细则9），选择京东支付-带银联标识的农业银行信用卡完成在线分期支付"
  ],
  children: [
    {
      source_rule_key: "reviewed:jd-installment-random-reduction",
      heading: "分期随机立减",
      evidence_fragments: [
        "分期实付金额满60元随机立减优惠",
        "有机会立减0.1-500元（限3期及以上）",
        "分期随机立减活动同一用户每日限参与1次，每月限3次"
      ]
    },
    {
      source_rule_key: "reviewed:jd-installment-fixed-reduction",
      heading: "分期满3000元减50元",
      evidence_fragments: [
        "分期满3000元减50元（限6期及以上）优惠",
        "分期满减活动同一用户共限参与1次"
      ]
    }
  ],
  trailing_evidence_fragments: [
    "同一订单，限使用一档优惠，若随机立减优惠与分期满减优惠同时满足，按最大优惠享受，可和平台的免息优惠叠加",
    "活动总名额于活动开始时间一次性释放，名额有限，先到先得，抢完即止",
    "卡片是否支持分期、满减优惠是否可使用，以结算页/收银台展示为准"
  ]
}] as const satisfies readonly ReviewedRuleSplitDefinition[];
