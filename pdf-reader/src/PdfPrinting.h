#pragma once

class QPdfDocument;
class QPrinter;

namespace pdfreader {

bool printPdfDocument(QPdfDocument &document, QPrinter &printer, int currentPage);

} // namespace pdfreader
