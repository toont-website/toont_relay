import { NextRequest, NextResponse } from "next/server";
import { createHmac, timingSafeEqual } from "node:crypto";
import { getEnv } from "@/lib/config/env";
import { getSlackClient } from "@/lib/slack/client";
import {
  RENTAL_INQUIRY_EVENT,
  RENTAL_ISSUE_EVENT,
  RENTAL_ISSUE_REPLIED_EVENT,
  handleRentalInquiryReported,
  handleRentalIssueReplied,
  handleRentalIssueReported,
  rentalInquiryPayload,
  rentalIssuePayload,
  rentalIssueRepliedPayload,
  webhookOrigin,
} from "@/lib/rental-issue/relay";
import { logger } from "@/lib/logger";
import { displayPhoneNumber } from "@/lib/utils/phone";
import type { CsToolWebhookEvent } from "@/lib/cs-tool/types";
import {
  buildAlimtalkDailySummarySlackMessage,
  buildAlimtalkSendFailureSlackMessage,
  buildFerroCollectFailedSlackMessage,
  buildOrderReminderSlackMessage,
} from "@/lib/slack/messages/cs-notifications";

function verifyWebhookSignature(
  signature: string,
  timestamp: string,
  body: string,
  secret: string
): boolean {
  if (!signature || !timestamp) return false;

  // 5분 초과 거부 (replay attack 방지)
  const elapsed = Date.now() - new Date(timestamp).getTime();
  if (isNaN(elapsed) || elapsed > 5 * 60 * 1000) return false;

  try {
    const expected =
      "sha256=" +
      createHmac("sha256", secret)
        .update(`${timestamp}.${body}`)
        .digest("hex");

    const sigBuf = Buffer.from(signature);
    const expectedBuf = Buffer.from(expected);

    if (sigBuf.length !== expectedBuf.length) return false;
    return timingSafeEqual(sigBuf, expectedBuf);
  } catch {
    return false;
  }
}

export async function POST(request: NextRequest) {
  const body = await request.text();
  const env = getEnv();

  const signature = request.headers.get("x-webhook-signature") ?? "";
  const timestamp = request.headers.get("x-webhook-timestamp") ?? "";
  const eventType = request.headers.get("x-webhook-event") ?? "";

  // 렌탈 이상 접수: 운영 CS와 스테이징 CS 모두 받는다. 스테이징은 시험 채널에만 올리고 답도 스테이징으로 보낸다.
  if (eventType === RENTAL_ISSUE_EVENT) {
    const origin = webhookOrigin(signature, timestamp, body, env);
    if (!origin) {
      logger.warn({ eventType }, "CS Tool 웹훅 서명 검증 실패");
      return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
    }
    const parsed = rentalIssuePayload.safeParse((JSON.parse(body) as { data?: unknown }).data);
    if (!parsed.success) return NextResponse.json({ ok: false, error: "INVALID_PAYLOAD" }, { status: 400 });
    const handled = await handleRentalIssueReported(parsed.data, origin, { slack: getSlackClient(), env: env });
    logger.info({ origin, messageId: parsed.data.message.id, result: handled.body }, "렌탈 이상 접수 처리");
    return NextResponse.json(handled.body, { status: handled.status });
  }

  // 렌탈 일반 문의: 이상 접수와 같은 서명·채널 규칙으로 받고, [답변하기] 없이 올린다.
  if (eventType === RENTAL_INQUIRY_EVENT) {
    const origin = webhookOrigin(signature, timestamp, body, env);
    if (!origin) {
      logger.warn({ eventType }, "CS Tool 웹훅 서명 검증 실패");
      return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
    }
    const parsed = rentalInquiryPayload.safeParse((JSON.parse(body) as { data?: unknown }).data);
    if (!parsed.success) return NextResponse.json({ ok: false, error: "INVALID_PAYLOAD" }, { status: 400 });
    const handled = await handleRentalInquiryReported(parsed.data, origin, { slack: getSlackClient(), env: env });
    logger.info({ origin, messageId: parsed.data.message.id, result: handled.body }, "렌탈 문의 처리");
    return NextResponse.json(handled.body, { status: handled.status });
  }

  // 렌탈 이상 접수에 직원이 CS 화면에서 답함: 접수 스레드에 남긴다.
  if (eventType === RENTAL_ISSUE_REPLIED_EVENT) {
    const origin = webhookOrigin(signature, timestamp, body, env);
    if (!origin) {
      logger.warn({ eventType }, "CS Tool 웹훅 서명 검증 실패");
      return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
    }
    const parsed = rentalIssueRepliedPayload.safeParse((JSON.parse(body) as { data?: unknown }).data);
    if (!parsed.success) return NextResponse.json({ ok: false, error: "INVALID_PAYLOAD" }, { status: 400 });
    const handled = await handleRentalIssueReplied(parsed.data, origin, { slack: getSlackClient(), env: env });
    logger.info({ origin, orderId: parsed.data.orderId, result: handled.body }, "렌탈 이상 접수 CS 답변 알림");
    return NextResponse.json(handled.body, { status: handled.status });
  }

  if (!verifyWebhookSignature(signature, timestamp, body, env.CS_TOOL_WEBHOOK_SECRET)) {
    logger.warn({ eventType }, "CS Tool 웹훅 서명 검증 실패");
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
  }

  const event: CsToolWebhookEvent = JSON.parse(body);
  logger.info({ event: event.event, data: event.data }, "CS Tool 웹훅 수신");

  const slackClient = getSlackClient();

  try {
    if (event.event === "order.created") {
      const order = event.data.order ?? event.data;
      const phone = order.phone ? displayPhoneNumber(order.phone) : "";
      const stageName = order.currentStageName ?? "미배정";
      const product = order.productNames ?? order.itemDescription ?? "-";

      const lines = [
        `📋 *새 주문이 등록됐어요!*`,
        ``,
        `*주문자:* ${order.customerName}${phone ? ` (${phone})` : ""}`,
        `*상품:* ${product}`,
        `*단계:* ${stageName}`,
      ];
      if (order.itemDescription && order.productNames) lines.push(`*주문내용:* ${order.itemDescription}`);
      if (order.address) lines.push(`*주소:* ${order.address}`);
      if (order.dueDate) lines.push(`*납기:* ${order.dueDate}`);
      lines.push(``, `<https://cs.toont.co.kr/?view=operations&orderId=${order.id}|CS Tool에서 관리하기>`);

      await slackClient.chat.postMessage({
        channel: env.SLACK_CHANNEL_ORDER,
        text: `📋 새 주문: ${order.customerName} — ${product}`,
        attachments: [
          {
            color: "#36C759",
            blocks: [
              {
                type: "section",
                text: { type: "mrkdwn", text: lines.join("\n") },
              },
            ],
          },
        ],
      });
    }

    if (event.event === "order.deleted") {
      logger.info({ data: event.data }, "order.deleted 페이로드");
      const order = event.data.order ?? event.data;
      const customerName = order.customerName ?? order.customer_name ?? "주문";
      const phone = order.phone ? displayPhoneNumber(order.phone) : "";
      const product = order.productNames ?? order.itemDescription ?? order.product_names ?? order.item_description ?? "";

      await slackClient.chat.postMessage({
        channel: env.SLACK_CHANNEL_ORDER,
        text: `🗑️ 주문 삭제: ${customerName}${product ? ` — ${product}` : ""}`,
        attachments: [
          {
            color: "#FF3B30",
            blocks: [
              {
                type: "section",
                text: {
                  type: "mrkdwn",
                  text: `🗑️ *주문이 삭제됐어요*\n\n*주문자:* ${customerName}${phone ? ` (${phone})` : ""}${product ? `\n*상품:* ${product}` : ""}`,
                },
              },
            ],
          },
        ],
      });
    }

    // 단계 이동 (접수→제작 등)
    if (event.event === "order.stage_changed") {
      const order = event.data.order ?? event.data;
      const changes = event.data.changes ?? {};
      const phone = order.phone ? displayPhoneNumber(order.phone) : "";
      const product = order.productNames ?? order.itemDescription ?? "-";
      const prevStage = changes.previousStageName ?? "미배정";
      const currStage = changes.currentStageName ?? order.currentStageName ?? "미배정";

      await slackClient.chat.postMessage({
        channel: env.SLACK_CHANNEL_OPERATION,
        text: `🔄 ${order.customerName}: ${prevStage} → ${currStage}`,
        attachments: [
          {
            color: "#2196F3",
            blocks: [
              {
                type: "section",
                text: {
                  type: "mrkdwn",
                  text: `🔄 *단계가 변경됐어요*\n\n*주문자:* ${order.customerName}${phone ? ` (${phone})` : ""}\n*상품:* ${product}\n*단계:* ${prevStage} → *${currStage}*\n\n<https://cs.toont.co.kr/?view=operations&orderId=${order.id}|CS Tool에서 관리하기>`,
                },
              },
            ],
          },
        ],
      });
    }

    // 마감일 변경 (구캘 드래그 등)
    if (event.event === "order.deadline_changed") {
      const order = event.data.order ?? event.data;
      const changes = event.data.changes ?? {};
      const phone = order.phone ? displayPhoneNumber(order.phone) : "";
      const product = order.productNames ?? order.itemDescription ?? "-";
      const stageName = changes.stageName ?? order.currentStageName ?? "미배정";
      const prevDeadline = changes.previousDeadline ? new Date(changes.previousDeadline).toLocaleDateString("ko-KR") : "-";
      const newDeadline = changes.newDeadline ? new Date(changes.newDeadline).toLocaleDateString("ko-KR") : "-";
      const source = changes.source === "google_calendar" ? " (구글 캘린더)" : "";

      await slackClient.chat.postMessage({
        channel: env.SLACK_CHANNEL_OPERATION,
        text: `📅 ${order.customerName}: 마감 ${prevDeadline} → ${newDeadline}`,
        attachments: [
          {
            color: "#FF9500",
            blocks: [
              {
                type: "section",
                text: {
                  type: "mrkdwn",
                  text: `📅 *마감일이 변경됐어요*${source}\n\n*주문자:* ${order.customerName}${phone ? ` (${phone})` : ""}\n*상품:* ${product}\n*단계:* ${stageName}\n*마감:* ${prevDeadline} → *${newDeadline}*\n\n<https://cs.toont.co.kr/?view=operations&orderId=${order.id}|CS Tool에서 관리하기>`,
                },
              },
            ],
          },
        ],
      });
    }

    // 상태 변경 (완료/취소)
    if (event.event === "order.status_changed") {
      const order = event.data.order ?? event.data;
      const changes = event.data.changes ?? {};
      const phone = order.phone ? displayPhoneNumber(order.phone) : "";
      const product = order.productNames ?? order.itemDescription ?? "-";
      const prevStatus = changes.previousStatus ?? "-";
      const currStatus = changes.currentStatus ?? order.status ?? "-";

      const statusMap: Record<string, string> = {
        pending: "대기",
        in_progress: "진행중",
        completed: "완료",
        cancelled: "취소",
      };

      const color = currStatus === "completed" ? "#36C759"
        : currStatus === "cancelled" ? "#FF3B30"
        : "#2196F3";

      await slackClient.chat.postMessage({
        channel: env.SLACK_CHANNEL_OPERATION,
        text: `🔄 ${order.customerName}: ${statusMap[prevStatus] ?? prevStatus} → ${statusMap[currStatus] ?? currStatus}`,
        attachments: [
          {
            color,
            blocks: [
              {
                type: "section",
                text: {
                  type: "mrkdwn",
                  text: `🔄 *주문 상태가 변경됐어요*\n\n*주문자:* ${order.customerName}${phone ? ` (${phone})` : ""}\n*상품:* ${product}\n*상태:* ${statusMap[prevStatus] ?? prevStatus} → *${statusMap[currStatus] ?? currStatus}*\n\n<https://cs.toont.co.kr/?view=operations&orderId=${order.id}|CS Tool에서 관리하기>`,
                },
              },
            ],
          },
        ],
      });
    }

    if (event.event === "order.reminder_due") {
      await slackClient.chat.postMessage(
        buildOrderReminderSlackMessage(event.data, env.SLACK_CHANNEL_OPERATION)
      );
    }

    if (event.event === "alimtalk.daily_summary") {
      await slackClient.chat.postMessage(
        buildAlimtalkDailySummarySlackMessage(event.data, env.SLACK_CHANNEL_OPERATION)
      );
    }

    if (event.event === "alimtalk.send_failed") {
      await slackClient.chat.postMessage(
        buildAlimtalkSendFailureSlackMessage(event.data, env.SLACK_CHANNEL_OPERATION)
      );
    }

    if (event.event === "ferro.collect_failed") {
      // 전용 채널 설정이 없으면 운영 알림 채널로 보낸다.
      await slackClient.chat.postMessage(
        buildFerroCollectFailedSlackMessage(event.data, env.SLACK_CHANNEL_FERRO_ALERT ?? env.SLACK_CHANNEL_OPERATION)
      );
    }

    if (event.event === "inventory.updated") {
      const item = event.data.item ?? event.data;
      const change = event.data.change ?? {};

      // 실제 페이로드 로그 (디버깅용)
      logger.info({ item, change }, "inventory.updated 페이로드");

      const itemName = item.name ?? item.productName ?? item.sku ?? "품목";
      const itemSku = item.sku ?? "-";
      const unit = item.unit ?? "개";
      const currentQty = item.quantity ?? item.stock ?? "?";
      const changeQty = Math.abs(change.quantity ?? 0);

      // 음수 수량이면 실제로는 입고 (주문 취소/복원)
      const isNegativeOutbound = change.type !== "inbound" && (change.quantity ?? 0) < 0;
      const isInbound = change.type === "inbound" || isNegativeOutbound;
      const color = isInbound ? "#36C759" : "#2196F3";
      const icon = isInbound ? "📥 입고" : "📤 출고";
      const sign = isInbound ? "+" : "-";
      const reason = change.reason ? ` · ${change.reason}` : "";

      await slackClient.chat.postMessage({
        channel: env.SLACK_CHANNEL_INVENTORY,
        text: `${icon} ${itemName} ${sign}${changeQty}`,
        attachments: [
          {
            color,
            blocks: [
              {
                type: "section",
                text: {
                  type: "mrkdwn",
                  text: `${icon} *${itemName}* (\`${itemSku}\`)\n>${sign}${changeQty}${unit}${reason}\n\n*현재 재고:* ${currentQty}${unit}\n\n<https://cs.toont.co.kr/?view=inventory|재고 관리하기>`,
                },
              },
            ],
          },
        ],
      });
    }

    if (event.event === "inventory.low_stock") {
      const item = event.data.item ?? event.data;
      const itemName = item.name ?? item.productName ?? item.sku ?? "품목";
      const unit = item.unit ?? "개";
      const currentQty = item.quantity ?? item.stock ?? "?";
      const minQty = item.minQuantity ?? item.minStock ?? "?";

      await slackClient.chat.postMessage({
        channel: env.SLACK_CHANNEL_INVENTORY,
        text: `⚠️ 재고 부족: ${itemName} (${currentQty}${unit})`,
        attachments: [
          {
            color: "#FF3B30",
            blocks: [
              {
                type: "section",
                text: {
                  type: "mrkdwn",
                  text: `⚠️ *재고가 부족해요!*\n\n*품목:* ${itemName} (${item.sku ?? "-"})\n*현재:* ${currentQty}${unit}\n*기준:* ${minQty}${unit}\n\n발주를 검토해주세요.\n\n<https://cs.toont.co.kr/?view=inventory|재고 관리하기>`,
                },
              },
            ],
          },
        ],
      });
    }
  } catch (error) {
    logger.error({ event: event.event, error }, "CS Tool 웹훅 처리 실패");
    return NextResponse.json({ error: "Processing failed" }, { status: 500 });
  }

  return NextResponse.json({ ok: true });
}
