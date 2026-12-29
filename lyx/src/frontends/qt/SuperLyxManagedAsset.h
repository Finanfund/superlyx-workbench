// -*- C++ -*-
// This file is part of LyX, the document processor.
// Licence details can be found in the file COPYING.

#ifndef SUPERLYXMANAGEDASSET_H
#define SUPERLYXMANAGEDASSET_H

#include <QJsonObject>
#include <QString>

namespace lyx {
namespace frontend {

// The caller supplies the saved filename of the authorized live buffer and
// the active LyX profile directory for receipts for named assets.
QJsonObject stageSuperLyxManagedAsset(QString const & documentPath,
	QJsonObject const & request, QString const & profilePath = {});

// An empty result indicates a valid managed resource for this document.
QString validateSuperLyxManagedAssetReference(QString const & documentPath,
	QString const & relativePath, QString const & profilePath = {});

} // namespace frontend
} // namespace lyx

#endif

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.
