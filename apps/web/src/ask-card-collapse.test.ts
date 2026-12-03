import { describe, expect, it } from 'vitest';
import type {
  AskUserQuestionAnswerPayload,
  AskUserQuestionSpec
} from '@agent-dock/agent-dock-shared';
import {
  buildAnsweredQuestionViews,
  shouldCollapseAnsweredAskCard,
  shouldCollapseAskAnswerCard
} from './ask-card-collapse';

const spec: AskUserQuestionSpec = {
  id: 'ask_deploy',
  title: '发布策略',
  questions: [
    {
      id: 'q1',
      prompt: '选择部署环境',
      multi: false,
      allowOther: true,
      options: [
        { value: 'staging', label: 'Staging', description: '预发环境' },
        { value: 'prod', label: 'Production', description: '生产环境', recommended: true }
      ]
    },
    {
      id: 'q2',
      prompt: '选择发布方式',
      multi: true,
      allowOther: false,
      options: [
        { value: 'canary', label: '金丝雀' },
        { value: 'all', label: '全量' }
      ]
    }
  ]
};

describe('buildAnsweredQuestionViews', () => {
  it('keeps every original option and marks only the final selection', () => {
    const views = buildAnsweredQuestionViews(spec, [{
      questionId: 'q1',
      prompt: '选择部署环境',
      selectedValues: ['prod'],
      selectedLabels: ['Production'],
      otherText: '发布前先跑 smoke test'
    }, {
      questionId: 'q2',
      prompt: '选择发布方式',
      selectedValues: ['canary', 'all'],
      selectedLabels: ['金丝雀', '全量']
    }]);

    expect(views).toHaveLength(2);
    expect(views[0].options.map(option => option.label)).toEqual(['Staging', 'Production']);
    expect(views[0].options.map(option => option.selected)).toEqual([false, true]);
    expect(views[0].otherText).toBe('发布前先跑 smoke test');
    expect(views[0].otherSelected).toBe(true);
    expect(views[0].answered).toBe(true);

    expect(views[1].options.map(option => option.selected)).toEqual([true, true]);
    expect(views[1].otherSelected).toBe(false);
    expect(views[1].allowOther).toBe(false);
  });

  it('matches legacy answers without questionId by question order and keeps unanswered rows', () => {
    const views = buildAnsweredQuestionViews(spec, [{
      questionId: 'legacy_q1',
      prompt: '选择部署环境',
      selectedValues: [],
      selectedLabels: ['Staging']
    }]);

    expect(views[0].options.map(option => option.selected)).toEqual([true, false]);
    expect(views[1].options.every(option => !option.selected)).toBe(true);
    expect(views[1].answered).toBe(false);
  });
});

describe('collapse heuristics', () => {
  const answer = (count: number): AskUserQuestionAnswerPayload => ({
    version: 1,
    questionId: 'ask_deploy',
    source: 'web',
    answeredAt: '2026-12-03T00:00:00.000Z',
    answers: Array.from({ length: count }, (_, index) => ({
      questionId: `q${index + 1}`,
      prompt: `问题 ${index + 1}`,
      selectedValues: ['a'],
      selectedLabels: ['A']
    }))
  });

  it('collapses three or more questions, keeps one or two short questions expanded', () => {
    const two = buildAnsweredQuestionViews(spec, []);
    expect(shouldCollapseAnsweredAskCard(two)).toBe(false);

    const three: AskUserQuestionSpec = {
      ...spec,
      questions: [...spec.questions, {
        id: 'q3',
        prompt: '是否通知业务方',
        multi: false,
        allowOther: false,
        options: [{ value: 'yes', label: '通知' }, { value: 'no', label: '不通知' }]
      }]
    };
    expect(shouldCollapseAnsweredAskCard(buildAnsweredQuestionViews(three, []))).toBe(true);

    expect(shouldCollapseAskAnswerCard(answer(2))).toBe(false);
    expect(shouldCollapseAskAnswerCard(answer(3))).toBe(true);
  });

  it('collapses long option descriptions even with only two questions', () => {
    const verbose: AskUserQuestionSpec = {
      ...spec,
      questions: spec.questions.map(question => ({
        ...question,
        options: question.options.map(option => ({
          ...option,
          description: '很长的选项说明'.repeat(20)
        }))
      }))
    };
    expect(shouldCollapseAnsweredAskCard(buildAnsweredQuestionViews(verbose, []))).toBe(true);

    const longAnswer = answer(2);
    longAnswer.answers[0] = {
      ...longAnswer.answers[0],
      prompt: '请描述'.repeat(100),
      otherText: '补充'.repeat(100)
    };
    expect(shouldCollapseAskAnswerCard(longAnswer)).toBe(true);
  });
});
