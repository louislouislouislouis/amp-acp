import { describe, expect, it } from 'bun:test';
import { toAcpNotifications } from './to-acp.js';

function agentText(text: string) {
  const [notification] = toAcpNotifications(
    { type: 'assistant', message: { content: [{ type: 'text', text }] } },
    'session-1',
  );
  const update = notification!.update;
  return update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text' ? update.content.text : undefined;
}

describe('toAcpNotifications text', () => {
  it('lists Amp suggested replies as Markdown', () => {
    const text = agentText([
      'Nothing changed on `acme`.',
      '',
      '<suggested-replies>',
      '**Create the facilities**, and stage the `device-reg` configs',
      '**Only create the facilities** for now',
      '</suggested-replies>',
    ].join('\n'));

    expect(text).toBe([
      'Nothing changed on `acme`.',
      '',
      '**Suggested replies**',
      '- **Create the facilities**, and stage the `device-reg` configs',
      '- **Only create the facilities** for now',
    ].join('\n'));
  });

  it('leaves user text alone', () => {
    const [notification] = toAcpNotifications(
      { type: 'user', message: { content: [{ type: 'text', text: '<suggested-replies>\nx\n</suggested-replies>' }] } },
      'session-1',
    );
    expect(notification!.update).toMatchObject({ content: { text: '<suggested-replies>\nx\n</suggested-replies>' } });
  });
});
