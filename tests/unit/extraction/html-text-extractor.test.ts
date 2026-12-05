import { describe, expect, it } from 'vitest';
import { HtmlTextExtractor } from '../../../src/extraction/html-text-extractor';

describe('HtmlTextExtractor', () => {
  const extractor = new HtmlTextExtractor();

  it('keeps inline text together and inserts boundaries between blocks', () => {
    expect(extractor.extract('<p>会<strong>議</strong>資料</p><p>次</p>')).toBe('会議資料\n次');
  });

  it('decodes entities and excludes executable or hidden content', () => {
    const extracted = extractor.extract(
      '<head><title>header</title></head><script>secret()</script><style>.x{}</style>' +
        '<div>会&nbsp;議 &amp; 資料</div><div hidden>hidden</div><template>template</template>',
    );
    expect(extracted).toBe('会 議 & 資料');
  });

  it('retains visible attribute-like markup and quote ranges when removing large payloads', () => {
    const data = 'ABCD'.repeat(9_000);
    const newsletter =
      '<style>' +
      data +
      '</style><p>本文</p>' +
      '<IMG class="sample" src = "data:image/png;base64,' +
      data +
      '">' +
      "<script type='text/javascript'>" +
      data +
      '</script>' +
      '<div class="moz-cite-prefix">引用</div><p>末尾</p>';
    expect(extractor.extractBody(newsletter)).toEqual({
      text: '本文\n引用\n末尾',
      quoteHeaderRanges: [3, 6],
    });
    expect(extractor.extract('<textarea><style>' + data + '</style></textarea>')).toBe(
      '<style>' + data + '</style>',
    );
    expect(extractor.extract('<p title="<style>' + data + '</style>">件名</p>')).toBe('件名');
    expect(
      extractor.extract(
        '<img src="data:,' + data + '"><select><style>' + data + '</style></select>',
      ),
    ).toBe(data);
    expect(
      extractor.extract(
        '<script><!--<script></script><p>hidden</p></script><b>表示</b>' + '<!--' + data + '-->',
      ),
    ).toBe('表示');
  });
});
