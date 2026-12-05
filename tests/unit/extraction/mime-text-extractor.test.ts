import { describe, expect, it } from 'vitest';
import type { MimePart } from '../../../src/domain/models';
import { MimeTextExtractor } from '../../../src/extraction/mime-text-extractor';

describe('MimeTextExtractor', () => {
  const extractor = new MimeTextExtractor();

  it('prefers plain text over its HTML alternative and records attachment names separately', () => {
    const mime: MimePart = {
      contentType: 'multipart/mixed',
      parts: [
        {
          contentType: 'multipart/alternative',
          parts: [
            { contentType: 'text/html', body: '<p>HTML body only</p>' },
            { contentType: 'text/plain', body: 'plain body' },
          ],
        },
        { contentType: 'application/pdf', name: '会議資料.pdf', body: 'attachment content' },
      ],
    };

    expect(extractor.extract(mime)).toEqual({
      bodyTexts: ['plain body'],
      attachmentNames: ['会議資料.pdf'],
      hasAttachments: true,
      isEncrypted: false,
    });
  });

  it('does not add an attached message body to the parent body', () => {
    const mime: MimePart = {
      contentType: 'multipart/mixed',
      parts: [
        { contentType: 'text/plain', body: 'parent body' },
        {
          contentType: 'message/rfc822',
          name: 'forwarded.eml',
          parts: [{ contentType: 'text/plain', body: 'attached message secret' }],
        },
      ],
    };

    expect(extractor.extract(mime)).toEqual({
      bodyTexts: ['parent body'],
      attachmentNames: ['forwarded.eml'],
      hasAttachments: true,
      isEncrypted: false,
    });
  });

  it('traverses the outer message/rfc822 wrapper', () => {
    const mime: MimePart = {
      contentType: 'message/rfc822',
      parts: [{ contentType: 'text/plain', body: 'wrapped body' }],
    };
    expect(extractor.extract(mime).bodyTexts).toEqual(['wrapped body']);
  });

  it('returns no body text for an encrypted message', () => {
    const mime: MimePart = {
      contentType: 'multipart/encrypted',
      parts: [
        { contentType: 'application/pgp-encrypted', body: 'Version: 1' },
        { contentType: 'application/octet-stream', body: 'ciphertext' },
      ],
    };
    expect(extractor.extract(mime)).toEqual({
      bodyTexts: [],
      attachmentNames: [],
      hasAttachments: false,
      isEncrypted: true,
    });
  });

  it('treats empty plain text as the preferred alternative and records unnamed attachments', () => {
    const mime: MimePart = {
      contentType: 'multipart/mixed',
      parts: [
        {
          contentType: 'multipart/alternative',
          parts: [
            { contentType: 'text/html', body: '<p>HTML text</p>' },
            { contentType: 'text/plain' },
          ],
        },
        { contentType: 'application/octet-stream', name: '', body: 'attachment payload' },
      ],
    };
    expect(extractor.extract(mime)).toEqual({
      bodyTexts: [''],
      attachmentNames: [],
      hasAttachments: true,
      isEncrypted: false,
    });
  });

  it('uses the API decryption status when MIME children are missing or decrypted', () => {
    expect(extractor.extract({ contentType: 'multipart/mixed', decryptionStatus: 'fail' })).toEqual(
      {
        bodyTexts: [],
        attachmentNames: [],
        hasAttachments: false,
        isEncrypted: true,
      },
    );
    expect(
      extractor.extract({
        contentType: 'text/plain',
        body: 'decrypted plaintext',
        decryptionStatus: 'success',
      }),
    ).toEqual({ bodyTexts: [], attachmentNames: [], hasAttachments: false, isEncrypted: true });
  });

  it('keeps signed mail searchable and does not mistake signed-data for encrypted content', () => {
    const mime: MimePart = {
      contentType: 'multipart/signed',
      parts: [
        { contentType: 'text/plain', body: 'signed message body' },
        {
          contentType: 'application/pkcs7-mime',
          headers: { 'content-type': ['application/pkcs7-mime; smime-type=signed-data'] },
          body: 'signature',
        },
      ],
    };
    expect(extractor.extract(mime)).toEqual({
      bodyTexts: ['signed message body'],
      attachmentNames: [],
      hasAttachments: false,
      isEncrypted: false,
    });
  });
});
