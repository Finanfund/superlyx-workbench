/**
 * \file RenderGraphic.cpp
 * This file is part of LyX, the document processor.
 * Licence details can be found in the file COPYING.
 *
 * \author Angus Leeming
 *
 * Full author contact details are available in file CREDITS.
 */

#include <config.h>

#include "RenderGraphic.h"

#include "insets/Inset.h"

#include "Buffer.h"
#include "LyX.h"
#include "LyXRC.h"
#include "MetricsInfo.h"

#include "frontends/FontMetrics.h"
#include "frontends/Painter.h"

#include "graphics/GraphicsImage.h"

#include "support/FileName.h"
#include "support/gettext.h"

using namespace std;

namespace lyx {


RenderGraphic::RenderGraphic(Inset const * inset)
	: inset_(inset), loader_(inset->buffer().fileName())
{
	loader_.connect(bind(&Inset::updateFrontend, inset));
}


RenderGraphic::RenderGraphic(RenderGraphic const & other, Inset const * inset)
	: RenderBase(other), inset_(inset), loader_(other.loader_), params_(other.params_),
	  display_width_(other.display_width_), display_height_(other.display_height_),
	  display_keep_aspect_ratio_(other.display_keep_aspect_ratio_),
	  display_scale_(other.display_scale_)
{
	loader_.connect(bind(&Inset::updateFrontend, inset));
}


void RenderGraphic::setDisplaySize(Length const & width, Length const & height,
		bool keep_aspect_ratio)
{
	display_width_ = width;
	display_height_ = height;
	display_keep_aspect_ratio_ = keep_aspect_ratio;
}


void RenderGraphic::setDisplayScale(unsigned int scale)
{
	display_scale_ = max(1u, scale);
}


RenderBase * RenderGraphic::clone(Inset const * inset) const
{
	return new RenderGraphic(*this, inset);
}

void RenderGraphic::reload() const
{
	loader_.reload();
}

void RenderGraphic::update(graphics::Params const & params)
{
	params_ = params;
	display_scale_ = max(1u, params_.scale);

	if (!params_.filename.empty())
		loader_.reset(params_.filename, params_);
}


namespace {

bool displayGraphic(graphics::Params const & params)
{
	return params.display && lyxrc.display_graphics;
}


docstring const statusMessage(graphics::Params const & params,
			   graphics::ImageStatus status)
{
	docstring ret;

	if (!displayGraphic(params))
		ret = _("Not shown.");
	else {
		switch (status) {
		case graphics::WaitingToLoad:
			ret = _("Not shown.");
			break;
		case graphics::Loading:
			ret = _("Loading...");
			break;
		case graphics::Converting:
			ret = _("Converting to loadable format...");
			break;
		case graphics::Loaded:
			ret = _("Loaded into memory. Generating pixmap...");
			break;
		case graphics::ScalingEtc:
			ret = _("Scaling etc...");
			break;
		case graphics::Ready:
			ret = _("Ready to display");
			break;
		case graphics::ErrorNoFile:
			ret = _("No file found!");
			break;
		case graphics::ErrorConverting:
			ret = _("Error converting to loadable format");
			break;
		case graphics::ErrorLoading:
			ret = _("Error loading file into memory");
			break;
		case graphics::ErrorGeneratingPixmap:
			ret = _("Error generating the pixmap");
			break;
		case graphics::ErrorUnknown:
			ret = _("No image");
			break;
		}
	}

	return ret;
}


bool readyToDisplay(graphics::Loader const & loader)
{
	if (!loader.image() || loader.status() != graphics::Ready)
		return false;
	return loader.image()->isDrawable();
}

} // namespace


void RenderGraphic::metrics(MetricsInfo & mi, Dimension & dim) const
{
	if (displayGraphic(params_)) {
		if (loader_.status() == graphics::WaitingToLoad)
			loader_.startLoading();
		if (!loader_.monitoring())
			loader_.startMonitoring();
		loader_.checkModifiedAsync();
	}

	bool const image_ready = displayGraphic(params_) && readyToDisplay(loader_);
	if (image_ready) {
		int const image_width = loader_.image()->width();
		int const image_height = loader_.image()->height();
		int width = image_width;
		int height = image_height;
		auto const rounded = [](double value) {
			return max(1, static_cast<int>(value + 0.5));
		};
		double const editor_scale = double(max(1u, display_scale_)) / 100.0;
		int const requested_width = display_width_.zero()
			? 0 : rounded(mi.base.inPixels(display_width_) * editor_scale);
		int const requested_height = display_height_.zero()
			? 0 : rounded(mi.base.inPixels(display_height_) * editor_scale);

		if (requested_width > 0 && requested_height > 0) {
			if (display_keep_aspect_ratio_) {
				double const factor = min(
					double(requested_width) / image_width,
					double(requested_height) / image_height);
				width = rounded(image_width * factor);
				height = rounded(image_height * factor);
			} else {
				width = requested_width;
				height = requested_height;
			}
		} else if (requested_width > 0) {
			width = requested_width;
			height = rounded(double(image_height) * width / image_width);
		} else if (requested_height > 0) {
			height = requested_height;
			width = rounded(double(image_width) * height / image_height);
		} else if (display_scale_ != params_.scale) {
			double const factor = double(display_scale_) / max(1u, params_.scale);
			width = rounded(image_width * factor);
			height = rounded(image_height * factor);
		}

		int const margins = inset_->leftOffset(mi.base.bv)
			+ inset_->rightOffset(mi.base.bv);
		int const available_width = mi.base.textwidth > margins
			? mi.base.textwidth - margins : 0;
		if (available_width > 0 && width > available_width) {
			height = rounded(double(height) * available_width / width);
			width = available_width;
		}

		dim.wid = width + margins;
		dim.asc = height;
		dim.des = 0;
		dim_ = dim;
		return;
	}

	dim.asc = 50;
	dim.des = 0;

	int font_width = 0;
	int font_height = 0;

	FontInfo msgFont(mi.base.font);
	msgFont.setFamily(SANS_FAMILY);

	// FIXME UNICODE
	docstring const justname = from_utf8(params_.filename.onlyFileName());
	if (!justname.empty()) {
		msgFont.setSize(FOOTNOTE_SIZE);
		font_width = theFontMetrics(msgFont).width(justname);
		font_height = theFontMetrics(msgFont).maxHeight();
	}

	docstring const msg = statusMessage(params_, loader_.status());
	if (!msg.empty()) {
		msgFont.setSize(TINY_SIZE);
		font_width = max(font_width,
			theFontMetrics(msgFont).width(msg));
		font_height += theFontMetrics(msgFont).maxAscent();
		dim.des = theFontMetrics(msgFont).maxDescent();
	}

	dim.wid = max(50, font_width + 15);
	dim.asc = max(50, font_height + 15);

	dim_ = dim;
}


void RenderGraphic::draw(PainterInfo & pi, int x, int y, bool const darkmode) const
{
	// This will draw the graphics. If the graphics has not been
	// loaded yet, we draw just a rectangle.
	int const x1 = x + inset_->leftOffset(pi.base.bv);
	int const y1 = y - dim_.asc;
	int const w = dim_.wid - inset_->leftOffset(pi.base.bv) - inset_->rightOffset(pi.base.bv);
	int const h = dim_.height();

	if (displayGraphic(params_) && readyToDisplay(loader_)) {
		using Role = frontend::Painter::ImageRole;
		pi.pain.image(x1, y1, w, h, *loader_.image(),
			darkmode ? Role::DarkSensitiveGraphic : Role::Graphic);
	} else {
		Color c = pi.change.changed() ? pi.change.color() : Color_foreground;
		pi.pain.rectangle(x1, y1, w, h, c);

		// Print the file name.
		FontInfo msgFont = pi.base.font;
		msgFont.setPaintColor(c);
		msgFont.setFamily(SANS_FAMILY);
		string const justname = params_.filename.onlyFileName();

		if (!justname.empty()) {
			msgFont.setSize(FOOTNOTE_SIZE);
			pi.pain.text(x1 + 6, y - theFontMetrics(msgFont).maxAscent() - 4,
			             from_utf8(justname), msgFont);
		}

		// Print the message.
		docstring const msg = statusMessage(params_, loader_.status());
		if (!msg.empty()) {
			msgFont.setSize(TINY_SIZE);
			pi.pain.text(x1 + 6, y - 4, msg, msgFont);
		}
	}
	pi.change.paintCue(pi, x1, y1, x1 + w, y1 + h);
}


} // namespace lyx

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.
