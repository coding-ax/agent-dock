import type {
  AskUserQuestionAnswerItem,
  AskUserQuestionAnswerPayload,
  AskUserQuestionSpec
} from '@agent-dock/agent-dock-shared';

/** 超过 3 题即视为“内容较多”，默认收起原始选项/问答列表。 */
export const ASK_CARD_DENSE_QUESTION_THRESHOLD = 3;
/** 选项/问答文本总量超过该字符数也视为内容较多（题目少但选项描述很长）。 */
export const ASK_CARD_DENSE_CHAR_THRESHOLD = 420;

export interface AnsweredOptionView {
  value: string;
  label: string;
  description?: string;
  recommended: boolean;
  selected: boolean;
}

export interface AnsweredQuestionView {
  questionId: string;
  prompt: string;
  multi: boolean;
  allowOther: boolean;
  options: AnsweredOptionView[];
  /** 用户填写的「其他」自定义答案（仅用于回显，不改写原始选项）。 */
  otherText?: string;
  otherSelected: boolean;
  answered: boolean;
}

/**
 * 把「原始题目 + 选项」与「最终回答」合并为回显视图：
 * 每个原始选项都会保留，仅通过 `selected` 标记区分已选/未选，绝不裁剪信息。
 */
export function buildAnsweredQuestionViews(
  spec: AskUserQuestionSpec,
  answers: readonly AskUserQuestionAnswerItem[]
): AnsweredQuestionView[] {
  return spec.questions.map((question, index) => {
    const byId = answers.find(item => item.questionId === question.id);
    // 个别历史数据可能丢失 questionId；仅在候选项的 id 不属于本 spec 时按题目顺序回退，
    // 避免把一条已明确属于别的问题的回答错配过来。
    const indexCandidate = answers[index];
    const answer = byId
      ?? (indexCandidate && !spec.questions.some(item => item.id === indexCandidate.questionId)
        ? indexCandidate
        : undefined);
    const selectedValues = new Set(answer?.selectedValues ?? []);
    const selectedLabels = new Set((answer?.selectedLabels ?? []).map(label => label.trim()));
    const otherText = answer?.otherText?.trim() || undefined;
    const options = question.options.map(option => ({
      value: option.value,
      label: option.label,
      ...(option.description ? { description: option.description } : {}),
      recommended: Boolean(option.recommended),
      selected: selectedValues.has(option.value) || selectedLabels.has(option.label.trim())
    }));
    return {
      questionId: question.id,
      prompt: question.prompt,
      multi: question.multi,
      allowOther: question.allowOther,
      options,
      ...(otherText ? { otherText } : {}),
      otherSelected: Boolean(otherText),
      answered: options.some(option => option.selected) || Boolean(otherText)
    };
  });
}

function answeredViewsCharCount(views: readonly AnsweredQuestionView[]): number {
  return views.reduce((total, view) => {
    const optionChars = view.options.reduce(
      (sum, option) => sum + option.label.length + (option.description?.length ?? 0),
      0
    );
    return total + view.prompt.length + optionChars + (view.otherText?.length ?? 0);
  }, 0);
}

/** 已回答卡片的原始选项视图是否需要默认折叠（题目数或文本量任一超阈值）。 */
export function shouldCollapseAnsweredAskCard(views: readonly AnsweredQuestionView[]): boolean {
  if (views.length >= ASK_CARD_DENSE_QUESTION_THRESHOLD) return true;
  return answeredViewsCharCount(views) >= ASK_CARD_DENSE_CHAR_THRESHOLD;
}

/** 回答回显卡片（Q/A 列表）是否需要默认折叠。 */
export function shouldCollapseAskAnswerCard(payload: AskUserQuestionAnswerPayload): boolean {
  if (payload.answers.length >= ASK_CARD_DENSE_QUESTION_THRESHOLD) return true;
  const chars = payload.answers.reduce(
    (total, item) =>
      total
      + item.prompt.length
      + item.selectedLabels.reduce((sum, label) => sum + label.length, 0)
      + (item.otherText?.length ?? 0),
    0
  );
  return chars >= ASK_CARD_DENSE_CHAR_THRESHOLD;
}
