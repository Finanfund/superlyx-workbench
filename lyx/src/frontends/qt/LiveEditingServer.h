// This file is part of LyX, the document processor.
// Licence details can be found in the file COPYING.

#ifndef LYX_FRONTEND_LIVEEDITINGSERVER_H
#define LYX_FRONTEND_LIVEEDITINGSERVER_H

#include <QJsonObject>

#include <vector>

namespace lyx { class Buffer; }

namespace lyx::frontend {

class GuiApplication;
class GuiView;

namespace live {

struct NativeParagraphEdit;

void startLiveEditingServer(GuiApplication & app);
void restoreLiveEditingHighlights(Buffer & buffer);

QJsonObject handleLiveRequest(GuiView & view, QJsonObject const & request);

/// User-confirmed full-source restoration from the native revision viewer.
QJsonObject handleLiveSourceRestore(GuiView & view, QJsonObject const & request);

QString liveEditHistoryPath(QJsonObject const & document);

// The native review dialog uses the same durable journal as MCP.
QJsonObject handleLiveReviewRequest(GuiView & view, QJsonObject const & request,
				   std::vector<NativeParagraphEdit> const & edits);

} // namespace live
} // namespace lyx::frontend

#endif

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.
