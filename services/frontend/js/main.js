// Highlight the sidebar link for the section in view.
(() => {
    const links = [...document.querySelectorAll('.nav a')];
    const sections = links
        .map((a) => document.querySelector(a.getAttribute('href')))
        .filter(Boolean);
    if (!('IntersectionObserver' in window) || !sections.length) return;

    const setCurrent = (id) =>
        links.forEach((a) =>
            a.getAttribute('href') === `#${id}`
                ? a.setAttribute('aria-current', 'true')
                : a.removeAttribute('aria-current')
        );

    setCurrent(sections[0].id);

    const observer = new IntersectionObserver(
        (entries) => entries.forEach((e) => e.isIntersecting && setCurrent(e.target.id)),
        { rootMargin: '-30% 0px -65% 0px' }
    );
    sections.forEach((s) => observer.observe(s));

    // The last section is too short to reach the trigger band, so mark it at the bottom of the page.
    const last = sections[sections.length - 1];
    addEventListener(
        'scroll',
        () => {
            if (innerHeight + scrollY >= document.documentElement.scrollHeight - 2) setCurrent(last.id);
        },
        { passive: true }
    );
})();

