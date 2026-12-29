// This file is part of LyX, the document processor.
// Licence details can be found in the file COPYING.

#ifndef LIVE_EDITING_DOCUMENT_H
#define LIVE_EDITING_DOCUMENT_H

#include "support/types.h"

#include <QByteArray>
#include <QJsonArray>
#include <QJsonObject>
#include <QString>

#include <functional>
#include <string>
#include <vector>

namespace lyx {

class Buffer;
class DocIterator;
class Inset;
class Paragraph;

namespace frontend {

class GuiView;

namespace live {

// These functions are called on the GUI thread.
QString paragraphHash(Buffer const & buffer, Paragraph const & paragraph);
QString nativeParagraphHash(Buffer const & buffer, Paragraph const & paragraph);
QByteArray nativeDocumentSnapshot(Buffer const & buffer);
bool matchesSourceHash(Buffer const & buffer, QString const & expected);
std::string reviewInsetShell(Inset const & inset);
std::string reviewParagraphLayoutState(Paragraph const & paragraph);
QJsonArray paragraphPath(DocIterator const & position);
QJsonArray paragraphRecords(Buffer & buffer);
bool liveDocumentHasActiveNativeEdit(GuiView & view, QString const & id);

// A journal callback returns an empty string on success. The first runs before
// an edit enters the undo stack. The second receives the committed snapshot.
using JournalCallback = std::function<QString(QJsonObject const &)>;

QJsonObject documentRequest(GuiView & view, QJsonObject const & request,
                            JournalCallback const & begin = {},
                            JournalCallback const & finish = {},
                            QString const & restoredBaseline = {});

// Native review passes paragraphs from its independent before and draft
// buffers. The review owns both buffers for the whole synchronous request.
struct NativeParagraphEdit {
	QString id;
	QString hash;
	Paragraph const * baseline;
	Paragraph const * replacement;
};

QJsonObject nativeReviewRequest(GuiView & view, QJsonObject const & request,
                               std::vector<NativeParagraphEdit> const & edits,
                               JournalCallback const & begin,
                               JournalCallback const & finish);

} // namespace live
} // namespace frontend
} // namespace lyx

#endif // LIVE_EDITING_DOCUMENT_H

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.
