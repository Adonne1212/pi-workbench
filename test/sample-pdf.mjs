export function samplePdf(secondPage = "Second") {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 3 /Kids [3 0 R 4 0 R 5 0 R] /MediaBox [0 0 200 200] /Resources << /Font << /F1 6 0 R >> >> >>",
    ...[7, 8, 9].map(id => `<< /Type /Page /Parent 2 0 R /Contents ${id} 0 R >>`),
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ...["First", secondPage, ""].map(label => {
      const stream = label ? `BT /F1 12 Tf 10 50 Td (${label}) Tj ET\n` : "";
      return `<< /Length ${stream.length} >>\nstream\n${stream}endstream`;
    }),
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  for (const [index, object] of objects.entries()) {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = pdf.length;
  return pdf + `xref\n0 ${offsets.length}\n0000000000 65535 f \n` +
    offsets.slice(1).map(offset => String(offset).padStart(10, "0") + " 00000 n \n").join("") +
    `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}
