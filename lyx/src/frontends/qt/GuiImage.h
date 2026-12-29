// -*- C++ -*-
/**
 * \file GuiImage.h
 * This file is part of LyX, the document processor.
 * Licence details can be found in the file COPYING.
 *
 * \author Angus Leeming
 * \author John Levon
 *
 * Full author contact details are available in file CREDITS.
 */

#ifndef GUIIMAGE_H
#define GUIIMAGE_H

#include "graphics/GraphicsImage.h"
#include "graphics/GraphicsParams.h"

#include <QFutureWatcher>
#include <QImage>
#include <QSize>
#include <QString>
#include <memory>

class QWidget;

namespace lyx {
namespace graphics {

class GuiImage : public Image
{
public:
	/// Access to the class is through newImage() and clone.
	GuiImage();
	///
	GuiImage(GuiImage const &);

	/// Retrieve the rendered image.
	QImage const & image() const;
	/**
	 * Retrieve an image with enough physical pixels for the requested editor
	 * size. PDF graphics are vector-rendered on demand instead of enlarging the
	 * low-resolution image used for layout metrics.
	 */
	QImage const & imageForDisplay(int width, int height,
		double pixel_ratio, QRgb dark_paper = 0, QWidget * viewport = nullptr) const;

private:
	/// Create a copy
	Image * clone() const override;
	/// Get the image width
	unsigned int width() const override;
	/// Get the image height
	unsigned int height() const override;
	// FIXME Is the image drawable ?
	bool isDrawable() const override { return true; }
	/**
	 * Load the image file into memory.
	 */
	bool load(support::FileName const & filename) override;
	bool load();
	/**
	 * Finishes the process of modifying transformed_, using
	 * \c params to decide on color, grayscale etc.
	 * \returns true if successful.
	 */
	bool setPixmap(Params const & params) override;

	/// Clip the image using params.
	bool clip(Params const & params);
	/// Rotate the image using params.
	bool rotate(Params const & params);
	/// Scale the image using params.
	bool scale(Params const & params);
	/// Keep the last raster for each of the two most recently used papers.
	void cachePdfRaster(QImage rendered, QRgb paper) const;

	/// The original loaded image.
	QImage original_;

	/// The transformed image for display.
	QImage transformed_;

	/// Cropped and rotated raster before layout scaling removed detail.
	QImage raster_display_;

	///
	bool is_transformed_;
	///
	QString fname_;
	/// Whether the source is a PDF rendered directly by QtPdf.
	bool is_pdf_ = false;
	/// Display transformations needed when re-rendering a PDF on demand.
	Params pdf_params_;
	/// Small PDF figures need only page dimensions during layout. The cached
	/// source is implicitly shared by clones and survives temporary-file cleanup.
	QByteArray pdf_source_;
	QSize pdf_pixels_;
	QSize pdf_layout_;
	mutable std::unique_ptr<QFutureWatcher<QImage>> pdf_render_;
	mutable QSize pdf_render_target_;
	mutable QRgb pdf_render_paper_ = 0;
	mutable bool pdf_ready_ = false;
	/// Display variants never tint the layout/export image.
	mutable QImage display_;
	mutable QRgb display_paper_ = 0;
	mutable qint64 display_source_ = 0;
	mutable QImage previous_pdf_display_;
	mutable QRgb previous_pdf_paper_ = 0;
};

} // namespace graphics
} // namespace lyx

#endif // GUIIMAGE_H

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.
