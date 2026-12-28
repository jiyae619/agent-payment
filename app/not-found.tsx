import Link from "next/link";

export default function NotFound() {
  return (
    <main className="page">
      <header className="brand">
        <h1>Okay-Pay</h1>
        <nav className="brand-nav">
          <Link href="/">Try it</Link>
        </nav>
      </header>
      <section className="hero">
        <h2>This page doesn&apos;t exist.</h2>
        <p className="sub">The link may be old or mistyped. <Link href="/" className="p-link">Go to the shopping assistant</Link>.</p>
      </section>
    </main>
  );
}
