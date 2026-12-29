// -*- C++ -*-
// This file is part of LyX. Licence details are in COPYING.
#ifndef GUIIMAGEDROP_H
#define GUIIMAGEDROP_H

#include <QList>
#include <QObject>
#include <QTimer>
#include <QUrl>

namespace lyx {
namespace frontend {

/// A modal inspector must not run inside the native OLE Drop callback.
/// Copy URLs while the native MIME object is alive; cancel if the view closes.
template <typename Handler>
void queueImageDrop(QObject * receiver, QList<QUrl> urls, Handler handler)
{
	QTimer::singleShot(0, receiver, [urls, handler]() { handler(urls); });
}

} // namespace frontend
} // namespace lyx
#endif

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.
