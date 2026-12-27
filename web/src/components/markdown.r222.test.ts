import { expect, it } from 'vitest';
import { keepOddTags } from './markdown';
it('R222: marks that are no HTML stay visible, real HTML is left alone', () => {
  expect(keepOddTags('<d>Hello<d>')).toBe('&lt;d&gt;Hello&lt;d&gt;');
  expect(keepOddTags('<lora:x:0.8>')).toBe('&lt;lora:x:0.8&gt;');
  expect(keepOddTags('<b>x</b><br><img src="a">')).toBe('<b>x</b><br><img src="a">');
  expect(keepOddTags('<script>x</script>')).toBe('<script>x</script>');
});
