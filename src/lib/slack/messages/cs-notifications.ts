import { displayPhoneNumber } from "@/lib/utils/phone";

const validChannelIdPattern = /^C[A-Z0-9]+$/;

type OrderReminderPayload = {
  channelId?: unknown;
  reminderType?: string;
  label?: string;
  targetDate?: string;
  orderId?: string;
  order?: {
    id?: string;
    customerName?: string;
    phone?: string;
    address?: string;
    productName?: string;
    productNames?: string;
    itemDescription?: string;
    deliveryEstimatedTime?: string | null;
  };
};

type AlimtalkDailySummaryPayload = {
  channelId?: unknown;
  summaryDate?: string;
  totalSent?: number;
  logsUrl?: string;
  items?: Array<{
    operationCode?: string;
    operationName?: string;
    count?: number;
  }>;
};

type AlimtalkSendFailurePayload = {
  channelId?: unknown;
  operationCode?: string;
  operationName?: string;
  errorMessage?: string;
  occurredAt?: string;
  logsUrl?: string;
  order?: {
    id?: string;
    orderId?: string | null;
    customerName?: string;
  };
};

type FerroCollectFailedPayload = {
  channelId?: unknown;
  kind?: string;
  title?: string;
  since?: string | null;
  lastSuccessAt?: string | null;
  lastFinishedAt?: string | null;
  errorSummary?: string | null;
};

export function resolveSlackChannelId(channelId: unknown, fallbackChannelId: string): string {
  return typeof channelId === "string" && validChannelIdPattern.test(channelId)
    ? channelId
    : fallbackChannelId;
}

export function buildOrderReminderSlackMessage(data: OrderReminderPayload, fallbackChannelId: string) {
  const order = data.order ?? {};
  const channel = resolveSlackChannelId(data.channelId, fallbackChannelId);
  const phone = order.phone ? displayPhoneNumber(order.phone) : "";
  const product = order.productName ?? order.productNames ?? order.itemDescription ?? "-";
  const title = getReminderTitle(data.reminderType, data.label);
  const lines = [
    `*${title}*`,
    "",
    `*고객:* ${order.customerName ?? "-"}`,
    `*상품:* ${product}`,
    `*예정일:* ${data.targetDate ?? "-"}`,
  ];

  if (phone) lines.push(`*전화번호:* ${phone}`);
  if (order.address) lines.push(`*주소:* ${order.address}`);
  if (data.reminderType === "delivery_due" || data.reminderType === "delivery_delay_due") {
    lines.push(`*도착예정시간:* ${order.deliveryEstimatedTime ?? "-"}`);
  }
  lines.push("", `<https://cs.toont.co.kr/?view=cards&orderId=${order.id ?? data.orderId}|CS TOONT에서 주문 보기>`);

  return {
    channel,
    text: `${title}: ${order.customerName ?? "주문"}`,
    attachments: [
      {
        color: data.reminderType === "delivery_delay_due" ? "#FF9500" : "#2196F3",
        blocks: [
          {
            type: "section",
            text: { type: "mrkdwn", text: lines.join("\n") },
          },
        ],
      },
    ],
  };
}

export function buildAlimtalkDailySummarySlackMessage(data: AlimtalkDailySummaryPayload, fallbackChannelId: string) {
  const channel = resolveSlackChannelId(data.channelId, fallbackChannelId);
  const items = Array.isArray(data.items) ? data.items : [];
  const lines = [
    `*전날 알림톡 발송 요약*`,
    "",
    `*기준일:* ${data.summaryDate ?? "-"}`,
    `*총 발송:* ${Number(data.totalSent ?? 0)}건`,
    "",
    ...items.map((item) => `- ${item.operationCode} ${item.operationName}: ${Number(item.count ?? 0)}건`),
  ];

  const blocks: Array<Record<string, unknown>> = [
    {
      type: "section",
      text: { type: "mrkdwn", text: lines.join("\n") },
    },
  ];
  if (typeof data.logsUrl === "string" && data.logsUrl.startsWith("https://")) {
    blocks.push({
      type: "actions",
      elements: [
        {
          type: "button",
          text: { type: "plain_text", text: "발송 이력 보기" },
          url: data.logsUrl,
        },
      ],
    });
  }

  return {
    channel,
    text: `전날 알림톡 발송 요약: ${Number(data.totalSent ?? 0)}건`,
    attachments: [
      {
        color: "#36C759",
        blocks,
      },
    ],
  };
}

export function buildAlimtalkSendFailureSlackMessage(data: AlimtalkSendFailurePayload, fallbackChannelId: string) {
  const channel = resolveSlackChannelId(data.channelId, fallbackChannelId);
  const order = data.order ?? {};
  const lines = [
    `🚨 *알림톡 발송 실패*`,
    "",
    `*알림톡:* ${data.operationCode ?? "-"} ${data.operationName ?? ""}`.trim(),
    `*주문:* ${order.orderId ?? order.id ?? "-"}`,
    `*고객:* ${order.customerName ?? "-"}`,
    `*실패 원인:* ${data.errorMessage ?? "알 수 없는 오류"}`,
    `*발생 시각:* ${data.occurredAt ?? "-"}`,
  ];
  const blocks: Array<Record<string, unknown>> = [
    {
      type: "section",
      text: { type: "mrkdwn", text: lines.join("\n") },
    },
  ];
  if (typeof data.logsUrl === "string" && data.logsUrl.startsWith("https://")) {
    blocks.push({
      type: "actions",
      elements: [
        {
          type: "button",
          text: { type: "plain_text", text: "실패 이력 보기" },
          url: data.logsUrl,
          style: "danger",
        },
      ],
    });
  }

  return {
    channel,
    text: `🚨 알림톡 발송 실패: ${data.operationCode ?? "-"} · ${order.customerName ?? "주문"}`,
    attachments: [
      {
        color: "#FF3B30",
        blocks,
      },
    ],
  };
}

const FERRO_KIND_LABEL: Record<string, string> = {
  login_failed: "Ferro 로그인 실패",
  no_data: "Ferro 목록을 받지 못함",
  page_changed: "Ferro 페이지 구조가 바뀜",
  timeout: "Ferro 응답 시간 초과",
  error: "Ferro 수집 오류",
  stale: "Ferro 수집이 45분 넘게 성공하지 못함",
};

// ISO 시각을 한국 시간(KST)으로 보여 준다. 읽을 수 없으면 "-".
export function formatKstTime(iso: unknown): string {
  if (typeof iso !== "string") return "-";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "-";
  const kst = new Date(ms + 9 * 60 * 60 * 1000).toISOString();
  return `${kst.slice(0, 10)} ${kst.slice(11, 16)} (KST)`;
}

// Ferro 수집이 멈추거나 실패했을 때. 이름·전화번호 같은 개인정보는 싣지 않는다.
export function buildFerroCollectFailedSlackMessage(data: FerroCollectFailedPayload, fallbackChannelId: string) {
  const channel = resolveSlackChannelId(data.channelId, fallbackChannelId);
  const kind = typeof data.kind === "string" ? data.kind : "";
  const title = data.title || FERRO_KIND_LABEL[kind] || "Ferro 수집 확인 필요";
  const lines = [
    `🚨 *Ferro 수집 문제*`,
    "",
    `*종류:* ${title}`,
    `*문제 시작:* ${formatKstTime(data.since)}`,
    `*마지막 성공:* ${formatKstTime(data.lastSuccessAt)}`,
    `*마지막 실행:* ${formatKstTime(data.lastFinishedAt)}`,
  ];
  if (typeof data.errorSummary === "string" && data.errorSummary.trim()) {
    lines.push(`*오류 요약:* ${data.errorSummary.trim().slice(0, 300)}`);
  }
  lines.push("", "Ferro 배송 현황이 CS에 반영되지 않을 수 있어요. 같은 문제는 6시간마다 다시 알려요.");

  return {
    channel,
    text: `🚨 Ferro 수집 문제: ${title}`,
    attachments: [
      {
        color: "#FF3B30",
        blocks: [{ type: "section", text: { type: "mrkdwn", text: lines.join("\n") } }],
      },
    ],
  };
}

function getReminderTitle(reminderType: string | undefined, label: string | undefined): string {
  if (reminderType === "film_due") return "필름예정일 D-3 리마인드";
  if (reminderType === "delivery_due") return "배송예정일 D-1 리마인드";
  if (reminderType === "delivery_delay_due") return "변경 배송예정일 D-1 리마인드";
  return `${label || "커스텀 일정"} D-1 리마인드`;
}
