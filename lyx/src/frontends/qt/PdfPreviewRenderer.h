// -*- C++ -*-
#ifndef LYX_PDF_PREVIEW_RENDERER_H
#define LYX_PDF_PREVIEW_RENDERER_H

#include "PdfPreviewColors.h"
#include "PdfRenderLimits.h"

#include <QCache>
#include <QElapsedTimer>
#include <QHashFunctions>
#include <QPainter>
#include <QPdfDocument>
#include <QThread>
#include <QVarLengthArray>
#include <QtPdfVersion>

#include <functional>
#include <memory>
#include <optional>
#include <utility>

namespace lyx {
namespace frontend {

struct PdfRasterProtection {
	QSize size;
	QImage mask;
};

// In-document PDF graphics and both PDF viewers must classify the same
// page at the same scale, before cropping or rotating the displayed image.
inline PdfRasterProtection pdfPageProtection(QPdfDocument & document, int page,
		bool protectScientificFigures)
{
	PdfRasterProtection result;
	result.size = document.pagePointSize(page).toSize().scaled(480, 480, Qt::KeepAspectRatio);
	if (result.size.isEmpty())
		return result;
	QPdfDocumentRenderOptions aliased;
	aliased.setRenderFlags(QPdfDocumentRenderOptions::RenderFlag::ImageAliased);
	QPdfDocumentRenderOptions halftone;
	halftone.setRenderFlags(QPdfDocumentRenderOptions::RenderFlag::ForceHalftone);
	result.mask = pdfRasterProtection(document.render(page, result.size, aliased),
		document.render(page, result.size, halftone), protectScientificFigures);
	return result;
}

// The canvas owns this object and calls it on the GUI thread. A private
// QPdfDocument on the worker outlives individual render and probe requests.
class PdfPreviewRenderer {
public:
	enum class DarkRasterPolicy { PreservePhotos, PreservePhotosAndPlots };

	explicit PdfPreviewRenderer(DarkRasterPolicy policy = DarkRasterPolicy::PreservePhotos)
		: protectScientificFigures_(policy == DarkRasterPolicy::PreservePhotosAndPlots)
	{}

	~PdfPreviewRenderer()
	{
		thread_.quit();
		thread_.wait();
	}

	void setSource(QString const & path, QString const & password = {})
	{
		++generation_;
		path_ = path;
		password_ = password;
		cache_.clear();
		wanted_.clear();
		frame_.clear();
		analysis_.reset();
		if (worker_)
			QMetaObject::invokeMethod(worker_, [worker = worker_, generation = generation_] {
				worker->open(generation, {}, {});
			}, Qt::QueuedConnection);
	}

	void closeSource()
	{
		setSource({});
		if (worker_)
			QMetaObject::invokeMethod(worker_, [] {}, Qt::BlockingQueuedConnection);
	}

	void setUpdateHandler(std::function<void()> handler)
	{
		updated_ = std::move(handler);
	}

	QRgb darkPaperColor() const { return darkPaper_; }

	bool setDarkPaperColor(QRgb color)
	{
		color = qRgb(qRed(color), qGreen(color), qBlue(color));
		if (darkPaper_ == color)
			return false;
		darkPaper_ = color;
		auto const outdated = [color](Key const & key) { return key.darkPaper && key.darkPaper != color; };
		for (Key const & key : cache_.keys()) {
			if (outdated(key))
				cache_.remove(key);
		}
		wanted_.removeIf([&](Request const & entry) { return outdated(entry.key); });
		return true;
	}

	// Each frame replaces queued work with the latest visible pages and zoom.
	// Canvases request visible pages first and optionally prefetch neighbors.
	void beginFrame(qreal dpr)
	{
		if (!qFuzzyCompare(dpr_, dpr)) {
			// Old zoom rasters are useful on the same display, but should not
			// be carried over as fallbacks at a different device pixel ratio.
			dpr_ = dpr;
			cache_.clear();
			wanted_.clear();
		}
		frame_.clear();
		frameCost_ = 0;
	}

	QImage image(int page, QSize pixels, bool dark, qint64 * renderMs = nullptr)
	{
		Key const key{page, pixels, dark ? darkPaper_ : 0};
		request(key, true);
		if (Raster const * exact = cache_.object(key)) {
			if (renderMs)
				*renderMs += exact->renderMs;
			return exact->image;
		}
		if (Key const previous = fallback(key); previous.page >= 0)
			return cache_.object(previous)->image;
		return {};
	}

	// Request one region in full-page device-pixel coordinates. Only the
	// requested region is rasterized and cached.
	QImage regionImage(int page, QSize pagePixels, QRect clip, bool dark, qint64 * renderMs = nullptr)
	{
		Key const key{page, pagePixels, dark ? darkPaper_ : 0, clip};
		request(key, true);
		if (Raster const * exact = cache_.object(key)) {
			if (renderMs && !exact->image.isNull())
				*renderMs += exact->renderMs;
			return exact->image;
		}
		return {};
	}

	void prefetch(int page, QSize pixels, bool dark)
	{
		request({page, pixels, dark ? darkPaper_ : 0}, false);
	}

	void prefetchPage(int page, QSizeF logicalSize, bool dark)
	{
		prefetch(page, pageRasterSizes(logicalSize * dpr_).preview, dark);
	}

	bool paintPageRaster(QPainter & painter, int page, QRectF const & rect, QRectF const & visible,
		bool dark, QColor const & paper, qint64 * renderMs = nullptr)
	{
		PageRasterSizes const raster = pageRasterSizes(rect.size() * dpr_);
		// Keep raster pixels aligned on fractional-scale displays while the
		// page rect continues to define selection and SyncTeX coordinates.
		QPointF const deviceOrigin = painter.deviceTransform().map(rect.topLeft());
		QPointF const snapped(qRound64(deviceOrigin.x()), qRound64(deviceOrigin.y()));
		QPointF const origin = rect.topLeft() + (snapped - deviceOrigin) / dpr_;
		if (raster.native.isEmpty() || raster.native == raster.preview) {
			QImage const preview = image(page, raster.preview, dark, renderMs);
			if (preview.isNull())
				return false;
			if (preview.size() != raster.native) {
				painter.drawImage(rect, preview);
				return true;
			}
			painter.save();
			painter.setClipRect(rect);
			painter.setRenderHint(QPainter::SmoothPixmapTransform, false);
			painter.drawImage(QRectF(origin, QSizeF(preview.size()) / dpr_), preview);
			painter.restore();
			return true;
		}

		QRectF const viewportPixels((visible.topLeft() - origin) * dpr_, visible.size() * dpr_);
		QRect const pageBounds(QPoint(0, 0), raster.native);
		QRect const area = viewportPixels.intersected(pageBounds).toAlignedRect();
		if (area.isEmpty())
			return false;

		QVarLengthArray<QRect, 16> clips;
		bool missingTile = false;
		for (int y = area.top() / tileSize_ * tileSize_; y <= area.bottom(); y += tileSize_) {
			for (int x = area.left() / tileSize_ * tileSize_; x <= area.right(); x += tileSize_) {
				QRect const clip = QRect(x, y, tileSize_, tileSize_).intersected(pageBounds);
				clips.append(clip);
				Raster const * tile = cache_.object({page, raster.native, dark ? darkPaper_ : 0, clip});
				missingTile |= !tile || tile->image.isNull();
			}
		}

		// Queue the quick preview before the new tiles. Once all visible
		// tiles are ready, skip the preview entirely.
		QImage const preview = missingTile ? image(page, raster.preview, dark, renderMs) : QImage();
		if (!preview.isNull())
			painter.drawImage(rect, preview);

		bool drewRaster = !preview.isNull();
		painter.save();
		painter.setClipRect(rect);
		painter.setRenderHint(QPainter::SmoothPixmapTransform, false);
		for (QRect const & clip : clips) {
			QImage const tile = regionImage(page, raster.native, clip, dark, renderMs);
			if (tile.isNull())
				continue;
			QRectF const target(origin + QPointF(clip.topLeft()) / dpr_, QSizeF(clip.size()) / dpr_);
			// Clear the preview under transparent pixels in completed tiles.
			if (!preview.isNull())
				painter.fillRect(target, paper);
			painter.drawImage(target, tile);
			drewRaster = true;
		}
		painter.restore();
		return drewRaster;
	}

	void endFrame()
	{
		wanted_.swap(frame_);
		dispatch();
	}

	// Optional text analysis uses the existing worker document. Each step
	// yields to new visible raster requests and to source changes.
	bool analyzePage(int page, std::function<bool(QPdfDocument &)> step, std::function<void()> done)
	{
		if (path_.isEmpty() || analysis_)
			return false;
		analysis_.emplace(PageAnalysis{page, std::move(step), std::move(done)});
		dispatch();
		return true;
	}
	bool hasPageAnalysis() const { return analysis_.has_value(); }

private:
	static constexpr int tileSize_ = 1024;

	struct PageRasterSizes {
		QSize preview;
		QSize native;
	};

	static PageRasterSizes pageRasterSizes(QSizeF requested)
	{
		// PDFium uses float clip coordinates. Leave headroom for rounding
		// and the padded clip edge before converting to integers.
		constexpr qreal tileCoordinateLimit = (1 << 24) - tileSize_;
		if (!requested.isValid() || qMax(requested.width(), requested.height()) >= tileCoordinateLimit)
			return {boundedPdfRasterSize(requested), {}};

		QSize const pixels(qMax(1, qRound(requested.width())), qMax(1, qRound(requested.height())));
		if (boundedPdfRasterSize(pixels) == pixels)
			return {pixels, pixels};
		constexpr qint64 zoomPreviewPixelBudget = 1024LL * 1024;
		return {boundedPdfRasterSize(pixels, zoomPreviewPixelBudget), pixels};
	}

	struct PageAnalysis {
		int page;
		std::function<bool(QPdfDocument &)> step;
		std::function<void()> done;
	};

	struct Key {
		int page = -1;
		QSize pixels;
		QRgb darkPaper = 0; // Light rasters are independent of the dark paper color.
		QRect clip;

		QSize imageSize() const { return clip.isValid() ? clip.size() : pixels; }

		bool operator==(Key const & other) const
		{
			return page == other.page && pixels == other.pixels && darkPaper == other.darkPaper
				&& clip == other.clip;
		}

		friend size_t qHash(Key const & key, size_t seed) noexcept
		{
			return qHashMulti(seed, key.page, key.pixels.width(), key.pixels.height(), key.darkPaper,
				key.clip.x(), key.clip.y(), key.clip.width(), key.clip.height());
		}
	};

	struct Request {
		Key key;
		bool visible;
	};

	struct Raster {
		QImage image;
		qint64 renderMs;
	};

	using RasterProtection = PdfRasterProtection;

	class Worker : public QObject {
	public:
		explicit Worker(bool protectScientificFigures)
			: protectScientificFigures_(protectScientificFigures)
		{}

		void open(quint64 generation, QString const & path, QString const & password)
		{
			if (generation_ != generation) {
				document_.reset();
				protection_.clear();
				generation_ = generation;
			}
			if (document_ || path.isEmpty())
				return;
			document_ = std::make_unique<QPdfDocument>();
			document_->setPassword(password);
			document_->load(path);
		}

		bool analyze(int page, std::function<bool(QPdfDocument &)> const & step)
		{
			return !document_ || document_->status() != QPdfDocument::Status::Ready
				|| page >= document_->pageCount() || step(*document_);
		}

		QImage render(Key const & key, QImage image)
		{
			if (!document_ || key.page >= document_->pageCount())
				return {};
			bool const clipped = key.clip.isValid();
			if (image.isNull())
				image = clipped ? renderRegion(key) : document_->render(key.page, key.pixels);
			if (key.darkPaper && !image.isNull()) {
				RasterProtection const protection = rasterProtection(key.page, image, clipped);
				applyDarkPdfColors(image, protection.mask, protection.size, key.pixels, key.clip.topLeft(), key.darkPaper);
			}
			return image;
		}

	private:
		QImage renderRegion(Key const & key)
		{
			QSize output = key.clip.size();
			QSize span = output;
			QSize scaled = key.pixels;
#if QTPDF_VERSION < QT_VERSION_CHECK(6, 11, 0)
			// PDFium before Chromium 140 truncates the point dimensions in
			// its clipped render path. Compensate at subpixel precision
			// using the ratio of the clip span to the output bitmap size.
			QSizeF const points = document_->pagePointSize(key.page);
			QSizeF const truncated(std::floor(points.width()), std::floor(points.height()));
			if (truncated.isEmpty())
				return {};
			if (points != truncated) {
				constexpr int precision = 32;
				scaled = QSize(qRound(key.pixels.width() * (precision * points.width() / truncated.width())),
					qRound(key.pixels.height() * (precision * points.height() / truncated.height())));
				span = QSize((output.width() + precision - 1) / precision,
					(output.height() + precision - 1) / precision);
				output = span * precision;
			}
#endif
			QPdfDocumentRenderOptions options;
			options.setScaledSize(scaled);
			// Qt subtracts the origin from the inclusive right and bottom.
			options.setScaledClipRect(QRect(key.clip.topLeft(), span + QSize(1, 1)));
			QImage image = document_->render(key.page, output, options);
			if (!image.isNull() && output != key.clip.size())
				image = image.copy(QRect(QPoint(0, 0), key.clip.size()));
			return image;
		}

		RasterProtection rasterProtection(int page, QImage const & image, bool clipped)
		{
			if (RasterProtection const * cached = protection_.object(page))
				return *cached;
			if (!clipped && !mayContainPdfRaster(image, protectScientificFigures_))
				return {};
			auto result = pdfPageProtection(*document_, page, protectScientificFigures_);
			protection_.insert(page, new RasterProtection(result));
			return result;
		}

		quint64 generation_ = 0;
		std::unique_ptr<QPdfDocument> document_;
		QCache<int, RasterProtection> protection_{16};
		bool const protectScientificFigures_;
	};

	static qsizetype costFor(Key const & key)
	{
		QSize const size = key.imageSize();
		qint64 const pixels = qint64(size.width()) * size.height();
		return qMax<qint64>(128, (pixels * sizeof(QRgb) + 1023) / 1024);
	}

	void request(Key const & key, bool visible)
	{
		QSize const size = key.imageSize();
		if (path_.isEmpty() || key.page < 0 || key.pixels.isEmpty()
		    || qint64(size.width()) * size.height() > pdfPagePixelBudget
		    || std::any_of(frame_.cbegin(), frame_.cend(), [&](Request const & entry) {
			return entry.key == key;
		}))
			return;
		qsizetype const cost = costFor(key);
		if (frameCost_ + cost > cache_.maxCost())
			return;
		frame_.push_back({key, visible});
		frameCost_ += cost;
	}

	Key fallback(Key const & key) const
	{
		Key nearest;
		double distance = std::numeric_limits<double>::max();
		for (Key const & candidate : cache_.keys()) {
			if (candidate.page != key.page || candidate.darkPaper != key.darkPaper || candidate.clip.isValid())
				continue;
			Raster const * entry = cache_.object(candidate);
			if (entry->image.isNull())
				continue;
			double const ratio = double(qMax(candidate.pixels.width(), key.pixels.width()))
				/ qMin(candidate.pixels.width(), key.pixels.width());
			if (ratio < distance || (ratio == distance && candidate.pixels.width() > nearest.pixels.width())) {
				nearest = candidate;
				distance = ratio;
			}
		}
		return nearest;
	}

	void dispatch()
	{
		if (busy_)
			return;
		auto const pending = std::find_if(wanted_.cbegin(), wanted_.cend(), [this](Request const & entry) {
			return !cache_.contains(entry.key);
		});
		if (pending == wanted_.cend() && !analysis_)
			return;
		if (!worker_) {
			worker_ = new Worker(protectScientificFigures_);
			worker_->moveToThread(&thread_);
			QObject::connect(&thread_, &QThread::finished, worker_, &QObject::deleteLater);
			thread_.start();
		}
		if (analysis_ && (pending == wanted_.cend() || !pending->visible)) {
			dispatchAnalysis();
			return;
		}
		busy_ = true;
		Key const key = pending->key;
		QImage original;
		if (key.darkPaper) {
			if (Raster const * previous = cache_.object({key.page, key.pixels, 0, key.clip}))
				original = previous->image;
		}
		QMetaObject::invokeMethod(worker_, [this, key, generation = generation_, dpr = dpr_,
			path = path_, password = password_, original = std::move(original)]() mutable {
			QElapsedTimer timer;
			timer.start();
			worker_->open(generation, path, password);
			QImage image = worker_->render(key, std::move(original));
			QMetaObject::invokeMethod(&receiver_, [this, key, generation, dpr,
				result = Raster{std::move(image), timer.elapsed()}]() mutable {
				complete(key, generation, dpr, std::move(result));
			}, Qt::QueuedConnection);
		}, Qt::QueuedConnection);
	}

	void dispatchAnalysis()
	{
		busy_ = true;
		QMetaObject::invokeMethod(worker_, [this, state = *analysis_, generation = generation_,
			path = path_, password = password_] {
			worker_->open(generation, path, password);
			bool const finished = worker_->analyze(state.page, state.step);
			QMetaObject::invokeMethod(&receiver_, [this, generation, finished] {
				busy_ = false;
				if (generation == generation_ && finished && analysis_) {
					auto done = std::move(analysis_->done);
					analysis_.reset();
					done();
				}
				dispatch();
			}, Qt::QueuedConnection);
		}, Qt::QueuedConnection);
	}

	void complete(Key const & key, quint64 generation, qreal dpr, Raster result)
	{
		busy_ = false;
		if (generation == generation_ && qFuzzyCompare(dpr, dpr_)
		    && (!key.darkPaper || key.darkPaper == darkPaper_)) {
			bool wanted = false;
			bool refresh = false;
			for (Request const & request : std::as_const(wanted_)) {
				// Keep the current frame ahead of old zoom levels in the LRU.
				cache_.object(request.key);
				wanted |= request.key == key;
				refresh |= request.visible && request.key == key;
			}
			if (!wanted && !key.clip.isValid() && !result.image.isNull()) {
				// A job already running when zoom changes can bridge the gap
				// until the current size renders, if the page is still visible.
				for (Request const & request : std::as_const(wanted_)) {
					if (request.visible && !request.key.clip.isValid()
					    && request.key.page == key.page && request.key.darkPaper == key.darkPaper
					    && !cache_.contains(request.key) && fallback(request.key).page < 0) {
						wanted = true;
						refresh = true;
						break;
					}
				}
			}
			if (wanted)
				cache_.insert(key, new Raster(std::move(result)), costFor(key));
			if (refresh && updated_)
				updated_();
		}
		dispatch();
	}

	QObject receiver_;
	QThread thread_;
	Worker * worker_ = nullptr;
	QCache<Key, Raster> cache_{pdfCacheBudgetKiB};
	QVector<Request> frame_;
	QVector<Request> wanted_;
	std::optional<PageAnalysis> analysis_;
	QString path_;
	QString password_;
	std::function<void()> updated_;
	qsizetype frameCost_ = 0;
	quint64 generation_ = 0;
	qreal dpr_ = 1.0;
	QRgb darkPaper_ = pdfDarkPaper;
	bool busy_ = false;
	bool const protectScientificFigures_;
};

} // namespace frontend
} // namespace lyx

#endif

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.
