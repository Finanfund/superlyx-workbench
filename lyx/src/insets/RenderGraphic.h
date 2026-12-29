// -*- C++ -*-
/**
 * \file RenderGraphic.h
 * This file is part of LyX, the document processor.
 * Licence details can be found in the file COPYING.
 *
 * \author Angus Leeming
 *
 * Full author contact details are available in file CREDITS.
 */

#ifndef RENDERGRAPHIC_H
#define RENDERGRAPHIC_H

#include "RenderBase.h"

#include "graphics/GraphicsLoader.h"
#include "graphics/GraphicsParams.h"
#include "support/Length.h"


namespace lyx {


class RenderGraphic : public RenderBase
{
public:
	explicit RenderGraphic(Inset const *);
	RenderGraphic(RenderGraphic const &, Inset const *);
	RenderBase * clone(Inset const *) const override;

	/// compute the size of the object returned in dim
	void metrics(MetricsInfo & mi, Dimension & dim) const override;
	/// draw inset
	void draw(PainterInfo & pi, int x, int y, bool const darkmode = false) const override;

	/// Refresh the info about which file to display and how to display it.
	void update(graphics::Params const & params);
	/// Set the requested on-screen size without changing loader/output params.
	void setDisplaySize(Length const & width, Length const & height,
		bool keep_aspect_ratio);
	/// Temporarily override the editor-only scale without changing output params.
	void setDisplayScale(unsigned int scale);
	/// Reloads the image if necessary
	void reload() const;

	/// equivalent to dynamic_cast
	RenderGraphic * asGraphic() override { return this; }

private:
	/// Not implemented.
	RenderGraphic & operator=(RenderGraphic const &);

	/// Reference to owner
	Inset const * inset_;

	/// The stored data.
	graphics::Loader loader_;
	graphics::Params params_;
	Length display_width_;
	Length display_height_;
	bool display_keep_aspect_ratio_ = false;
	unsigned int display_scale_ = 100;
};



} // namespace lyx

#endif // NOT RENDERGRAPHIC_H

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.
