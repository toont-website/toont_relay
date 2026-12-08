import { describe, expect, it } from "vitest";
import {
  buildAlimtalkDailySummarySlackMessage,
  buildAlimtalkSendFailureSlackMessage,
  buildFerroCollectFailedSlackMessage,
  formatKstTime,
  buildOrderReminderSlackMessage,
  resolveSlackChannelId,
} from "../cs-notifications";

describe("CS notification Slack messages", () => {
  it("지정 채널이 유효하면 payload 채널을 사용하고 아니면 fallback 사용", () => {
    expect(resolveSlackChannelId("C012ABCDEF", "CDEFAULT")).toBe("C012ABCDEF");
    expect(resolveSlackChannelId("G012ABCDEF", "CDEFAULT")).toBe("CDEFAULT");
    expect(resolveSlackChannelId(null, "CDEFAULT")).toBe("CDEFAULT");
  });

  it("주문 리마인드 메시지 생성", () => {
    const message = buildOrderReminderSlackMessage({
      channelId: "C012ABCDEF",
      reminderType: "delivery_delay_due",
      label: "변경 배송예정일",
      targetDate: "2026-06-02",
      order: {
        id: "order-1",
        customerName: "홍길동",
        phone: "01012345678",
        address: "서울",
        productName: "테이블",
        deliveryEstimatedTime: "14:00",
      },
    }, "CDEFAULT");

    expect(message.channel).toBe("C012ABCDEF");
    expect(message.text).toContain("변경 배송예정일");
    expect(message.attachments[0].blocks[0].text.text).toContain("홍길동");
    expect(message.attachments[0].blocks[0].text.text).toContain("14:00");
  });

  it("알림톡 요약 메시지는 이력 버튼을 포함", () => {
    const message = buildAlimtalkDailySummarySlackMessage({
      channelId: "bad",
      summaryDate: "2026-06-01",
      totalSent: 1,
      logsUrl: "https://cs.toont.co.kr/?view=alimtalk-logs",
      items: [
        { operationCode: "IN-003", operationName: "포인트 적립 내역 안내", count: 1 },
        { operationCode: "IN-006", operationName: "A/S 방문 당일 안내", count: 0 },
      ],
    }, "CDEFAULT");

    expect(message.channel).toBe("CDEFAULT");
    expect(message.text).toBe("전날 알림톡 발송 요약: 1건");
    expect(message.attachments[0].blocks[0].text.text).toContain("IN-006");
    expect(message.attachments[0].blocks[1].elements[0].text.text).toBe("발송 이력 보기");
  });

  it("알림톡 실패 메시지는 실패 원인과 이력 링크를 포함", () => {
    const message = buildAlimtalkSendFailureSlackMessage({
      channelId: "C012ABCDEF",
      operationCode: "IN-012",
      operationName: "당일 배송 안내",
      errorMessage: "SENDON_REQUEST_FAILED:HTTP_500",
      occurredAt: "2026-07-28T01:00:00.000Z",
      logsUrl: "https://cs.toont.co.kr/?view=alimtalk-logs&status=failed",
      order: { id: "order-1", orderId: "SHOP-1", customerName: "홍길동" },
    }, "CDEFAULT");

    expect(message.channel).toBe("C012ABCDEF");
    expect(message.text).toContain("IN-012");
    expect(message.attachments[0].blocks[0].text.text).toContain("SENDON_REQUEST_FAILED");
    expect(message.attachments[0].blocks[1].elements[0].text.text).toBe("실패 이력 보기");
  });
});

const text = (m: ReturnType<typeof buildFerroCollectFailedSlackMessage>) =>
  (m.attachments[0].blocks[0] as { text: { text: string } }).text.text;

describe("formatKstTime", () => {
  it("UTC 시각을 KST로 바꾼다", () => {
    expect(formatKstTime("2026-12-08T15:30:00.000Z")).toBe("2026-12-09 00:30 (KST)");
  });
  it("값이 없거나 잘못되면 -", () => {
    expect(formatKstTime(null)).toBe("-");
    expect(formatKstTime("abc")).toBe("-");
  });
});

describe("buildFerroCollectFailedSlackMessage", () => {
  const data = {
    kind: "login_failed",
    title: "Ferro 로그인 실패",
    since: "2026-12-08T01:00:00.000Z",
    lastSuccessAt: "2026-12-08T00:45:00.000Z",
    lastFinishedAt: "2026-12-08T01:00:00.000Z",
  };

  it("종류와 KST 시각을 담아 기본 채널로 보낸다", () => {
    const m = buildFerroCollectFailedSlackMessage(data, "COPERATION");
    expect(m.channel).toBe("COPERATION");
    expect(m.text).toContain("Ferro 로그인 실패");
    expect(text(m)).toContain("*마지막 성공:* 2026-12-08 09:45 (KST)");
    expect(text(m)).toContain("*문제 시작:* 2026-12-08 10:00 (KST)");
    expect(text(m)).not.toContain("오류 요약");
  });

  it("제목이 없으면 종류로 찾고, 오류 요약은 300자까지만 싣는다", () => {
    const m = buildFerroCollectFailedSlackMessage(
      { kind: "stale", lastSuccessAt: null, errorSummary: "x".repeat(500) },
      "COPERATION"
    );
    expect(m.text).toContain("45분 넘게");
    expect(text(m)).toContain("*마지막 성공:* -");
    expect(text(m)).toContain(`*오류 요약:* ${"x".repeat(300)}`);
    expect(text(m)).not.toContain("x".repeat(301));
  });

  it("알 수 없는 종류·빈 값도 깨지지 않는다", () => {
    const m = buildFerroCollectFailedSlackMessage({}, "COPERATION");
    expect(m.text).toContain("Ferro 수집 확인 필요");
  });

  it("올바른 channelId가 오면 그 채널을 쓴다", () => {
    expect(buildFerroCollectFailedSlackMessage({ ...data, channelId: "CABC1" }, "COPERATION").channel).toBe("CABC1");
    expect(buildFerroCollectFailedSlackMessage({ ...data, channelId: "bad" }, "COPERATION").channel).toBe("COPERATION");
  });
});
