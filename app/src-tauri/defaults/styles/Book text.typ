// Style: Book text
// Book typography: justified, hyphenated, paragraphs marked by an indent rather than space
// between them. A Gap (a blank line between paragraphs, where they end at every line ending)
// is a line of space, and the paragraph after it starts without its indent, as in a novel.

#set text(font: "Libertinus Serif", size: 11pt, hyphenate: true)
#set par(justify: true, first-line-indent: 1.2em, leading: 0.62em, spacing: 0.62em)
#show <gap>: block(width: 100%, height: 1em)
