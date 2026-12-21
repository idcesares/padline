# User guide

Padline is a public notepad. Open an address, type, and everyone on that address sees the same text live.

## Public by design

Anyone who knows an address can read and edit that pad, and the person running the site can see every pad. Do not put secrets in a pad. The site says this in one line on the landing page.

## Opening a pad

On the landing page, type an address, or press the random address button for something like `mellow-otter-42`. You can also go straight to `padline.page/any-name`.

An address is made of lowercase letters, digits and hyphens, up to 64 characters. Whatever you type is tidied up, and the page shows it as "Opens as ...":

| You type | It opens as |
| --- | --- |
| `Trip Food` | `trip-food` |
| `Ação_hoje` | `acao-hoje` |

Addresses are flat: `/trip-food` works, `/trip/food` does not. A few words are reserved for the site itself (for example `api`, `admin`, `report`, `about`); typing one shows a notice and lets you choose another.

A pad that nobody has typed in yet is not saved anywhere. It exists from your first keystroke.

## Writing

The editor is plain text with Markdown highlighting. The status pill in the top bar tells you the state: connecting, saving, saved, reconnecting or offline. Once connected, Saving means your edits are awaiting confirmation from the room. Below the text, a line shows the word count and the pad's size against its 1 MB limit.

Other people on the pad appear as avatars (yourself first, then up to five, then "+N"), with coloured cursors and selections in the text. Your name and colour are generated for you and kept on your device; they are not an account.

On wider screens, the top bar fades while you type. Move the pointer or press into the bar to bring it back. On narrow screens, the pad address and save status stay visible above the editor, with Preview, Share and More below it.

## Preview

**Preview** shows the pad as formatted Markdown beside the text. On a narrow screen it replaces the editor. Select **Preview** again to return to editing. It covers headings, emphasis, lists, task lists, quotes, code, tables, links and horizontal rules. Single line breaks are kept as line breaks, unlike strict Markdown. Images are not supported, raw HTML is shown as text, and only `http`, `https` and `mailto` links are clickable. Preview is only a view: it never changes the pad.

## Sharing

Select **Share** to see the full address and copy the link. Clicking the address in the top bar also copies it, even when the address is shortened to fit the screen. Anyone with the link can edit.

If copying is unavailable, the Share dialog opens with the address selected so you can copy it yourself.
In a short window, scroll inside Share to reach the QR code or inside More to reach the language picker. Escape closes either and returns focus to its button.

## Download

Open the menu and choose **Download .md** or **Download .txt** to save the pad's text.

## Print

Use your browser's Print command. The whole pad prints on light paper, without the top bar or buttons, under a line with its address. While editing, it prints the text as you typed it; with **Preview** on, it prints the formatted Markdown, with each web link's address after it.

## Theme and language

The menu switches between light, dark and system themes, and picks the language: English, Português, Español, Français, Deutsch or Italiano. Both are remembered on your device. On a first visit the language follows your browser's preferred languages, falling back to English.

## Working offline

Every pad you open is cached on your device. If you lose the connection, keep typing. Your edits merge when you reconnect, even if they take several messages to send. Each tab shows **Saving** until the room confirms the text you see. A full pad shows **Not synced**. If your changes are too large to sync, download a copy, shorten the text and choose **Try again**.

## Limits

| Limit | Value | What you see |
| --- | --- | --- |
| Pad size | about 1 MB | A "pad is full" banner with a full meter for everyone. The pad stops saving until you delete text. |
| People on one pad | about 50 | A "this pad is busy" notice with a retry button. |
| Address length | 64 characters | The landing page shows what the address becomes. |

The exact numbers are in [Configuration and limits](reference/configuration.md).

## When a pad is removed

If the site's operator blocks an address, opening it shows a "removed" notice with a category and a date. The pad's text is gone.
Keyboard focus starts at the notice heading. Tab moves to the first action.

## Reporting a pad

Open the menu and choose **Report this pad**, or use **Report a pad** at the bottom of the landing page. Pick a category, add a short note if you like, and optionally an email in case the operator needs to ask something. If the pad address or email needs correction, the form shows a message below that field. Do not paste the pad's content into the note. The answer is the same whether or not the address exists, and no IP address is stored.
