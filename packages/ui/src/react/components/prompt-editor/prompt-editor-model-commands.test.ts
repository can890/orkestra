/** @vitest-environment jsdom */
import { describe, expect, it, vi } from 'vitest';
import { PromptEditorModel } from './prompt-editor-model';

describe('PromptEditorModel ownership', () => {
  it('publishes draft changes without ever creating a view', () => {
    const model = new PromptEditorModel();
    const changed = vi.fn();
    const unsubscribe = model.subscribe(changed);
    model.setText('restored draft');
    expect(model.getText()).toBe('restored draft');
    expect(model.getSnapshot().editor).toBeNull();
    expect(changed).toHaveBeenCalledOnce();
    model.clear();
    expect(model.getText()).toBe('');
    model.setText('rejected submission');
    expect(model.getText()).toBe('rejected submission');
    unsubscribe();
    model.dispose();
  });

  it('keeps snapshot identity stable until something actually changes', () => {
    const model = new PromptEditorModel({ text: 'draft' });
    const snapshot = model.getSnapshot();
    model.setText('draft');
    expect(model.getSnapshot()).toBe(snapshot);
    expect(model.getSnapshot()).toBe(model.getSnapshot());
    model.dispose();
  });

  it('replaceTextRange updates live streaming ranges while keeping mentions intact', () => {
    const model = new PromptEditorModel();
    model.insertMention({ id: 'file-1', label: 'src/app.ts', kind: 'file' });
    const before = model.getText();
    const startOffset = before.length;

    const r1 = model.replaceTextRange(startOffset, startOffset, 'Merhaba');
    expect(model.getText()).toBe(`${before}Merhaba`);

    const r2 = model.replaceTextRange(r1.from, r1.to, 'Merhaba GitHub testleri');
    expect(model.getText()).toBe(`${before}Merhaba GitHub testleri`);

    // Cancel reverts only the live dictation range and preserves the mention chip.
    model.replaceTextRange(r2.from, r2.to, '');
    expect(model.getText()).toBe(before);
    model.dispose();
  });
});
