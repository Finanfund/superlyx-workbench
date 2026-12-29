// -*- C++ -*-
/**
 * \file LiveEditingSyntax.h
 * This file is part of LyX, the document processor.
 * Licence details can be found in the file COPYING.
 */

#ifndef LIVEEDITINGSYNTAX_H
#define LIVEEDITINGSYNTAX_H

#include <QJsonObject>
#include <QStringList>

namespace lyx {
namespace frontend {
namespace live {

/// Check current-format LyX serialization without loading a Buffer.
QJsonObject validateSyntax(QJsonObject const & request);

/// Limit new source references and active markup to document-editing authority.
QString checkSourceEdit(QString const & original, QString const & candidate,
                        QString const & documentPath, bool unnamed,
                        QString const & restoredBaseline = {});
bool checkPassThroughEdits(QStringList const & before, QStringList const & after);

} // namespace live
} // namespace frontend
} // namespace lyx

#endif

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.
