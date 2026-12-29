#ifndef PAINTEDICON_H
#define PAINTEDICON_H

#include <QApplication>
#include <QIconEngine>
#include <QPainter>
#include <QPixmap>
#include <QPixmapCache>
#include <QStyle>
#include <QStyleOption>

#include <atomic>
#include <functional>
#include <utility>

namespace lyx {
namespace frontend {

class PaintedIconEngine final : public QIconEngine
{
public:
	using Paint = std::function<void(QPainter &, QSize const &, QIcon::Mode, QIcon::State)>;

	PaintedIconEngine(QSize const & nativeSize, Paint paint, bool styleModes)
		: nativeSize_(nativeSize), paint_(std::move(paint)), styleModes_(styleModes), cacheId_(nextId())
	{}

	QIconEngine * clone() const override
	{
		return new PaintedIconEngine(nativeSize_, paint_, styleModes_);
	}

	QSize actualSize(QSize const & size, QIcon::Mode, QIcon::State) override
	{
		return nativeSize_.scaled(nativeSize_.boundedTo(size), Qt::KeepAspectRatio);
	}

	void paint(QPainter * painter, QRect const & rect, QIcon::Mode mode, QIcon::State state) override
	{
		QSize const size = actualSize(rect.size(), mode, state);
		QPixmap const image = render(size, painter->device()->devicePixelRatioF(), mode, state);
		QRect target(QPoint(), size);
		target.moveCenter(rect.center());
		painter->drawPixmap(target, image);
	}

	QPixmap pixmap(QSize const & size, QIcon::Mode mode, QIcon::State state) override
	{
		return scaledPixmap(size, mode, state, 1.0);
	}

#if QT_VERSION < QT_VERSION_CHECK(6, 0, 0)
	void virtual_hook(int id, void * data) override
	{
		if (id == QIconEngine::ScaledPixmapHook) {
			auto & arguments = *static_cast<ScaledPixmapArgument *>(data);
			arguments.pixmap = scaledPixmap(arguments.size, arguments.mode, arguments.state, arguments.scale);
		} else {
			QIconEngine::virtual_hook(id, data);
		}
	}
#endif

	QPixmap scaledPixmap(QSize const & size, QIcon::Mode mode, QIcon::State state, qreal scale)
#if QT_VERSION >= QT_VERSION_CHECK(6, 0, 0)
		override
#endif
	{
		// QIcon passed device pixels to this hook before Qt 6.8.
#if QT_VERSION < QT_VERSION_CHECK(6, 8, 0)
		return render(nativeSize_.scaled(size / scale, Qt::KeepAspectRatio), scale, mode, state);
#else
		return render(nativeSize_.scaled(size, Qt::KeepAspectRatio), scale, mode, state);
#endif
	}

private:
	QPixmap render(QSize const & canvasSize, qreal scale, QIcon::Mode mode, QIcon::State state)
	{
		if (canvasSize.isEmpty())
			return QPixmap();
		QString const key = QStringLiteral("SuperLyXIcon:%1:%2:%3:%4:%5:%6:%7")
			.arg(cacheId_).arg(canvasSize.width()).arg(canvasSize.height())
			.arg(scale, 0, 'g', 17).arg(mode).arg(state).arg(QApplication::palette().cacheKey());
		QPixmap image;
		if (QPixmapCache::find(key, &image))
			return image;
		QSize const size = actualSize(canvasSize, mode, state);
		image = QPixmap(canvasSize * scale);
		image.setDevicePixelRatio(scale);
		image.fill(Qt::transparent);
		{
			QPainter painter(&image);
			painter.translate((canvasSize.width() - size.width()) / 2.0,
			                  (canvasSize.height() - size.height()) / 2.0);
			paint_(painter, size, mode, state);
		}
		if (styleModes_ && mode != QIcon::Normal) {
			QStyleOption option;
			option.palette = QApplication::palette();
			QPixmap styled = QApplication::style()->generatedIconPixmap(mode, image, &option);
			if (!styled.isNull()) {
				styled.setDevicePixelRatio(scale);
				image = styled;
			}
		}
		QPixmapCache::insert(key, image);
		return image;
	}

	static quint64 nextId()
	{
		static std::atomic<quint64> id{0};
		return id.fetch_add(1, std::memory_order_relaxed);
	}

	QSize nativeSize_;
	Paint paint_;
	bool styleModes_;
	quint64 cacheId_;
};

inline QIcon paintedIcon(QSize const & size, PaintedIconEngine::Paint paint)
{
	return QIcon(new PaintedIconEngine(size, std::move(paint), false));
}

inline QIcon paintedIcon(QSize const & size, std::function<void(QPainter &, QSize const &)> paint)
{
	return QIcon(new PaintedIconEngine(size,
		[paint](QPainter & painter, QSize const & extent, QIcon::Mode, QIcon::State) {
			paint(painter, extent);
		}, true));
}

inline QIcon solidColorIcon(QSize const & size, QColor const & color)
{
	return paintedIcon(size, [color](QPainter & painter, QSize const & extent) {
		painter.fillRect(QRect(QPoint(), extent), color);
	});
}

inline QIcon selectedGlyphIcon(QIcon const & glyph, QSize const & iconSize)
{
	if (glyph.isNull())
		return glyph;
	return paintedIcon(glyph.actualSize(iconSize),
		[glyph](QPainter & painter, QSize const & size, QIcon::Mode mode, QIcon::State state) {
			QRect const rect(QPoint(), size);
			if (mode != QIcon::Selected) {
				glyph.paint(&painter, rect, Qt::AlignCenter, mode, state);
				return;
			}
			QPalette const palette = QApplication::style()->standardPalette();
			glyph.paint(&painter, rect, Qt::AlignCenter, QIcon::Normal, state);
			painter.setCompositionMode(QPainter::CompositionMode_SourceIn);
			painter.fillRect(rect, palette.color(QPalette::Active, QPalette::HighlightedText));
			painter.setCompositionMode(QPainter::CompositionMode_DestinationOver);
			painter.fillRect(rect, palette.color(QPalette::Active, QPalette::Highlight));
		});
}

} // namespace frontend
} // namespace lyx

#endif

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.
