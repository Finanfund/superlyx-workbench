#include "PdfPreviewColors.h"

#include <QTransform>
#include <cstdio>
#include <cstdlib>

using namespace lyx::frontend;

static void check(bool condition, char const * message)
{
	if (!condition) {
		std::fprintf(stderr, "%s\n", message);
		std::exit(1);
	}
}

static QImage plot(bool matching)
{
	QImage image(160, 120, QImage::Format_ARGB32);
	image.fill(Qt::white);
	for (int y = 10; y < 110; ++y) {
		int const value = 3 * (y - 60);
		QRgb const c = value < 0 ? qRgb(250, 250 + value, 250 + value)
			: qRgb(250 - value, 250 - value / 2, 250);
		for (int x = 30; x < 126; ++x)
			image.setPixel(x, y, c);
		for (int x = 132; x < 135; ++x)
			image.setPixel(x, y, matching ? c : qRgb(70, 2 * y, 40));
		image.setPixel(29, y, qRgb(0, 0, 0));
	}
	for (int x = 65; x < 80; ++x)
		image.setPixel(x, 42, qRgb(0, 0, 0));
	return image;
}

int main()
{
	QImage const original = plot(true);
	QImage page(370, 480, QImage::Format_ARGB32);
	page.fill(Qt::transparent);
	for (int y = 0; y < original.height(); ++y)
		std::copy_n(original.constScanLine(y), original.width() * 4, page.scanLine(y + 30) + 32 * 4);
	for (auto const & probe : {original, original.transformed(QTransform().rotate(90)), QImage(page)}) {
		QImage const mask = pdfRasterProtection(probe, probe, true);
		check(mask.size() == probe.size() && mask.constScanLine(65)[80] == uchar(PdfDarkTint::Heatmap),
			"missed a standalone or embedded heatmap");
	}
	QImage const mismatch = plot(false);
	check(!pdfHasMatchingColorScale(mismatch, mismatch.rect()), "accepted an unrelated color scale");
	QImage noisy = original;
	for (int y = 10; y < 110; ++y)
		for (int x = 30; x < 126; ++x)
			noisy.setPixel(x, y, qRgb((x * y) % 256, x * 2, (y * 17) % 256));
	check(!pdfHasMatchingColorScale(noisy, noisy.rect()), "mistook texture for a heatmap");
	check(darkGraphicRaster(noisy, pdfDarkPaper) == noisy, "recolored a photographic inset");
	QImage transparent(160, 120, QImage::Format_ARGB32);
	transparent.fill(Qt::transparent);
	for (int i = 10; i < 110; ++i) {
		transparent.setPixel(15, i, qRgb(0, 0, 0));
		transparent.setPixel(i, 105, qRgb(0, 0, 0));
	}
	auto const ink = darkGraphicRaster(transparent, pdfDarkPaper);
	check(ink.pixel(15, 50) == qRgb(255, 255, 255) && !qAlpha(ink.pixel(20, 50)),
		"transparent line art lost ink or alpha");
	QImage const mask = pdfRasterProtection(original, original, true);
	for (auto paper : {pdfDarkPaper, qRgb(46, 52, 64)}) {
		QImage dark = original;
		applyDarkPdfColors(dark, mask, original.size(), {}, {}, paper);
		check(darkGraphicRaster(original, paper) == dark, "editor and PDF heatmap colors differ");
		check(original.pixel(10, 10) == qRgb(255, 255, 255), "modified original bitmap");
		check(dark.pixel(10, 10) == paper, "white margin");
		check(dark.pixel(29, 40) == qRgb(255, 255, 255) && dark.pixel(70, 42) == qRgb(255, 255, 255),
			"lost axis or arrow");
		for (int y = 10; y < 110; ++y)
			check(dark.pixel(50, y) == dark.pixel(133, y), "color scale disagrees with field");
		check(qRed(dark.pixel(50, 20)) > qBlue(dark.pixel(50, 20))
			&& qRed(dark.pixel(50, 95)) < qBlue(dark.pixel(50, 95)), "reversed hues");
		QRect const clip(58, 27, 85, 64);
		QImage tile = original.copy(clip);
		applyDarkPdfColors(tile, mask, original.size(), original.size(), clip.topLeft(), paper);
		check(tile == dark.copy(clip), "tile boundary changed colors");
	}
}
