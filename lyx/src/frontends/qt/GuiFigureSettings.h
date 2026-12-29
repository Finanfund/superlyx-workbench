// -*- C++ -*-
/**
 * \file GuiFigureSettings.h
 * Modern unified Figure inspector with an isolated Workbench PDF preview.
 */

#ifndef GUI_FIGURE_SETTINGS_H
#define GUI_FIGURE_SETTINGS_H

#include <QByteArray>
#include <QString>

#include <functional>
#include <string>

namespace lyx {
namespace frontend {

class GuiView;

struct FigureDialogValues {
	QString file_name;
	QString caption;
	QString label;
	bool caption_has_structure = false;
	int width = 100;
	int editor_scale = 100;
	std::string placement = "document";
	std::string alignment = "document";
	bool wide = false;
};

using FigurePreviewBuilder = std::function<bool(
	FigureDialogValues const &, QByteArray &, QString &, QString &, QString &)>;
using FigureEditorScalePreview = std::function<void(int)>;
enum class FigureReplacementMode { PendingApply, Immediate };
using FigureSourceReplacement = std::function<bool(
	QString const &, FigureReplacementMode, QString &)>;
using FigureSourceRollback = std::function<bool(QString &)>;

bool showFigureDialog(GuiView * view, QString const & title,
	QString const & description, FigureDialogValues & values,
	FigurePreviewBuilder const & preview_builder = FigurePreviewBuilder(),
	FigureEditorScalePreview const & editor_scale_preview = FigureEditorScalePreview(),
	FigureSourceReplacement const & source_replacement = FigureSourceReplacement(),
	FigureSourceRollback const & source_rollback = FigureSourceRollback());

QString findFigureLatexEnvironment(QString const & document_source,
	QString const & label, QString const & file_name);

QString makeFigureLatex(FigureDialogValues const & values,
	QString const & existing_environment = QString());

} // namespace frontend
} // namespace lyx

#endif

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.
